import asyncio
import copy
import json
import os
import random
import string
import time
from pathlib import Path
from typing import Dict, List, Optional, Set
from aiohttp import web, WSMsgType

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
STATIC_DIR = BASE_DIR / "static"

with open(DATA_DIR / "teams_2027.json", "r", encoding="utf-8") as f:
    TEAMS_TEMPLATE = json.load(f)

with open(DATA_DIR / "players_2027.json", "r", encoding="utf-8") as f:
    PLAYERS_DATA = json.load(f)

PLAYERS_BY_ID: Dict[int, dict] = {p["id"]: p for p in PLAYERS_DATA}


def gen_code(length: int = 6) -> str:
    chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    return "".join(random.choice(chars) for _ in range(length))


def get_bid_increment(current_lakh: int) -> int:
    if current_lakh < 100:
        return 5
    if current_lakh < 200:
        return 10
    if current_lakh < 500:
        return 20
    return 25


def team_total_squad(team: dict) -> int:
    return team["retainedCount"] + len(team["bought"])


def team_overseas_count(team: dict) -> int:
    return team["retainedOverseas"] + sum(1 for p in team["bought"] if p["isOverseas"])


def can_team_bid(team: dict, player: dict, bid_lakh: int) -> tuple[bool, str]:
    total = team_total_squad(team)
    if total >= team["maxSquad"]:
        return False, "Squad is already full (25/25)"
    if player["isOverseas"] and team_overseas_count(team) >= team["maxOverseas"]:
        return False, "Overseas limit reached (8/8)"
    if team["purseLakh"] < bid_lakh:
        return False, "Insufficient purse"
    slots_after = total + 1
    if slots_after < team["minSquad"]:
        needed_more = team["minSquad"] - slots_after
        min_reserve = needed_more * 30
        if team["purseLakh"] - bid_lakh < min_reserve:
            return False, f"Must keep ₹{min_reserve}L for {needed_more} mandatory min-squad slot(s)"
    return True, ""


def compute_ai_valuation(team: dict, player: dict, room_seed: int) -> int:
    base = player["basePriceLakh"]
    rng = random.Random(room_seed * 10007 + player["id"] * 131 + sum(ord(c) for c in team["code"]))

    # Base multiplier from player profile
    mult = 1.0
    if player["isMarquee"]:
        mult += rng.uniform(1.8, 4.2)
    elif player["status"] == "Capped":
        mult += rng.uniform(0.5, 2.4)
    else:
        mult += rng.uniform(0.0, 1.8)

    caps = player["caps"]
    ipl_m = caps.get("ipl", 0)
    t20_m = caps.get("t20", 0)
    odi_m = caps.get("odi", 0)
    if ipl_m >= 50:
        mult += rng.uniform(0.6, 1.8)
    elif ipl_m >= 10:
        mult += rng.uniform(0.3, 1.0)
    if t20_m >= 30 or odi_m >= 30:
        mult += rng.uniform(0.3, 1.1)

    if player["specialism"] == "ALL-ROUNDER":
        mult += 0.35
    elif player["specialism"] == "WICKETKEEPER":
        mult += 0.2

    # Purse factor: teams with > 35 Cr bid harder
    purse = team["purseLakh"]
    open_slots = max(1, team["maxSquad"] - team_total_squad(team))
    avg_per_slot = purse / open_slots
    purse_factor = min(1.8, max(0.45, avg_per_slot / 450.0))

    raw_val = int(base * mult * purse_factor)
    # Round to nearest 5L
    val = max(base, (raw_val // 5) * 5)
    # Random pass chance for non-marquee players so not everyone goes to max
    if not player["isMarquee"] and rng.random() < 0.22:
        return 0
    # Cap at 60% of team purse unless desperate
    max_safe = int(purse * 0.6)
    return min(val, max_safe)


class AuctionRoom:
    def __init__(self, code: str, name: str, is_public: bool, host_id: str, host_name: str):
        self.code = code
        self.name = name
        self.is_public = is_public
        self.host_id = host_id
        self.created_at = time.time()
        self.seed = random.randint(1, 999999)

        self.settings = {
            "bidTimer": 12,
            "aiEnabled": True,
            "auctionMode": "official_sets",  # "official_sets" | "marquee_first"
        }
        self.custom_marquee_ids: Set[int] = {p["id"] for p in PLAYERS_DATA if p["isMarquee"]}

        self.teams: Dict[str, dict] = {t["code"]: copy.deepcopy(t) for t in TEAMS_TEMPLATE}
        for t in self.teams.values():
            t["bought"] = []
            t["ownerId"] = None
            t["ownerName"] = None

        self.clients: Dict[str, dict] = {}
        self.chat: List[dict] = []
        self.bid_log: List[dict] = []

        # Auction runtime state
        self.phase = "lobby"  # lobby | bidding | paused | result_pause | finished
        self.queue: List[dict] = []
        self.queue_index = -1
        self.current_player: Optional[dict] = None
        self.current_bid_lakh = 0
        self.highest_bidder: Optional[str] = None
        self.time_left = 0
        self.sold_players: List[dict] = []
        self.unsold_players: List[dict] = []
        self.pending_requests: Dict[int, Set[str]] = {}
        self.accepted_requests: Dict[int, Set[str]] = {}
        self.is_accelerated = False
        self.last_result: Optional[dict] = None

        self._loop_task: Optional[asyncio.Task] = None
        self._ai_task: Optional[asyncio.Task] = None

    def build_queue(self) -> List[dict]:
        marquee_ids = self.custom_marquee_ids
        all_players = [copy.deepcopy(p) for p in PLAYERS_DATA]
        for p in all_players:
            p["isMarquee"] = p["id"] in marquee_ids

        if self.settings["auctionMode"] == "marquee_first":
            marquee_list = [p for p in all_players if p["isMarquee"]]
            for p in marquee_list:
                p["displaySet"] = "MQ1"
                p["displaySetName"] = "Marquee Players"
            rest = [p for p in all_players if not p["isMarquee"]]
            for p in rest:
                p["displaySet"] = p["setCode"]
                p["displaySetName"] = f"Set {p['setNo']} ({p['setCode']})"
            return marquee_list + rest
        else:
            for p in all_players:
                p["displaySet"] = p["setCode"]
                p["displaySetName"] = f"Set {p['setNo']} ({p['setCode']})"
            return all_players

    def summary(self) -> dict:
        humans = sum(1 for c in self.clients.values() if not c.get("isSpectator"))
        return {
            "code": self.code,
            "name": self.name,
            "isPublic": self.is_public,
            "phase": self.phase,
            "playersConnected": len(self.clients),
            "humanTeams": humans,
            "auctionMode": self.settings["auctionMode"],
            "aiEnabled": self.settings["aiEnabled"],
        }

    def serialize_state(self) -> dict:
        teams_out = {}
        for code, t in self.teams.items():
            teams_out[code] = {
                **t,
                "totalSquad": team_total_squad(t),
                "overseasCount": team_overseas_count(t),
                "openSlots": t["maxSquad"] - team_total_squad(t),
                "openOverseas": t["maxOverseas"] - team_overseas_count(t),
            }

        upcoming = []
        if self.queue and self.queue_index >= 0:
            for p in self.queue[self.queue_index + 1 : self.queue_index + 7]:
                upcoming.append({
                    "id": p["id"],
                    "name": p["name"],
                    "specialism": p["specialism"],
                    "country": p["country"],
                    "basePriceLakh": p["basePriceLakh"],
                    "displaySet": p.get("displaySet", p["setCode"]),
                    "isMarquee": p["isMarquee"],
                })

        next_bid = None
        if self.current_player:
            if self.highest_bidder is None:
                next_bid = self.current_player["basePriceLakh"]
            else:
                next_bid = self.current_bid_lakh + get_bid_increment(self.current_bid_lakh)

        return {
            "type": "state",
            "room": {
                "code": self.code,
                "name": self.name,
                "isPublic": self.is_public,
                "hostId": self.host_id,
                "settings": self.settings,
                "marqueeIds": sorted(self.custom_marquee_ids),
            },
            "phase": self.phase,
            "teams": teams_out,
            "clients": [
                {
                    "id": cid,
                    "name": c["name"],
                    "teamCode": c["teamCode"],
                    "isSpectator": c["isSpectator"],
                }
                for cid, c in self.clients.items()
            ],
            "auction": {
                "currentPlayer": self.current_player,
                "currentBidLakh": self.current_bid_lakh,
                "nextBidLakh": next_bid,
                "highestBidder": self.highest_bidder,
                "timeLeft": self.time_left,
                "queueIndex": self.queue_index,
                "queueTotal": len(self.queue),
                "upcoming": upcoming,
                "soldCount": len(self.sold_players),
                "unsoldCount": len(self.unsold_players),
                "pendingCount": len(self.pending_requests),
                "requestedCount": len(self.accepted_requests),
                "pendingRequests": [
                    {
                        "playerId": pid,
                        "name": PLAYERS_BY_ID[pid]["name"],
                        "setCode": PLAYERS_BY_ID[pid]["setCode"],
                        "specialism": PLAYERS_BY_ID[pid]["specialism"],
                        "country": PLAYERS_BY_ID[pid]["country"],
                        "basePriceLakh": PLAYERS_BY_ID[pid]["basePriceLakh"],
                        "requestedBy": sorted(teams_set),
                    }
                    for pid, teams_set in self.pending_requests.items()
                    if pid in PLAYERS_BY_ID
                ],
                "acceptedRequests": [
                    {
                        "playerId": pid,
                        "name": PLAYERS_BY_ID[pid]["name"],
                        "setCode": PLAYERS_BY_ID[pid]["setCode"],
                        "specialism": PLAYERS_BY_ID[pid]["specialism"],
                        "country": PLAYERS_BY_ID[pid]["country"],
                        "basePriceLakh": PLAYERS_BY_ID[pid]["basePriceLakh"],
                        "requestedBy": sorted(teams_set),
                    }
                    for pid, teams_set in self.accepted_requests.items()
                    if pid in PLAYERS_BY_ID
                ],
                "isAccelerated": self.is_accelerated,
                "lastResult": self.last_result,
                "soldPlayers": self.sold_players[-30:],
                "unsoldPlayers": self.unsold_players[-30:],
            },
            "bidLog": self.bid_log[-30:],
            "chat": self.chat[-40:],
        }

    async def broadcast(self, payload: Optional[dict] = None):
        msg = json.dumps(payload if payload is not None else self.serialize_state())
        dead = []
        for cid, c in list(self.clients.items()):
            try:
                await c["ws"].send_str(msg)
            except Exception:
                dead.append(cid)
        for cid in dead:
            await self.remove_client(cid)

    async def add_chat(self, sender: str, text: str, team_code: Optional[str] = None, system: bool = False):
        entry = {
            "id": gen_code(8),
            "sender": sender,
            "teamCode": team_code,
            "text": text[:280],
            "system": system,
            "ts": int(time.time()),
        }
        self.chat.append(entry)
        if len(self.chat) > 100:
            self.chat = self.chat[-100:]
        await self.broadcast({"type": "chat", "entry": entry})

    async def remove_client(self, cid: str):
        c = self.clients.pop(cid, None)
        if not c:
            return
        if c["teamCode"] and c["teamCode"] in self.teams:
            t = self.teams[c["teamCode"]]
            if t["ownerId"] == cid:
                t["ownerId"] = None
                t["ownerName"] = None
        if self.host_id == cid and self.clients:
            self.host_id = next(iter(self.clients.keys()))
            new_host = self.clients[self.host_id]
            await self.add_chat("System", f"{new_host['name']} is now the room host.", system=True)
        if not self.clients:
            self.stop_tasks()
        else:
            await self.broadcast()

    def stop_tasks(self):
        if self._loop_task and not self._loop_task.done():
            self._loop_task.cancel()
        if self._ai_task and not self._ai_task.done():
            self._ai_task.cancel()

    async def start_auction(self):
        self.queue = self.build_queue()
        self.queue_index = -1
        self.sold_players = []
        self.unsold_players = []
        self.pending_requests = {}
        self.accepted_requests = {}
        self.bid_log = []
        self.is_accelerated = False
        await self.add_chat("Auctioneer", "Welcome to the TATA IPL 2027 Mini Auction! Let's begin.", system=True)
        await self.advance_player()
        if self._loop_task and not self._loop_task.done():
            self._loop_task.cancel()
        self._loop_task = asyncio.create_task(self.auction_tick_loop())

    async def advance_player(self):
        self.queue_index += 1
        if self.queue_index >= len(self.queue):
            self.phase = "finished"
            self.current_player = None
            self.time_left = 0
            await self.add_chat("Auctioneer", "The IPL 2027 Mini Auction is now complete!", system=True)
            await self.broadcast()
            return

        self.current_player = self.queue[self.queue_index]
        self.current_bid_lakh = self.current_player["basePriceLakh"]
        self.highest_bidder = None
        self.time_left = self.settings["bidTimer"]
        self.phase = "bidding"
        self.last_result = None
        self.bid_log.append({
            "type": "lot",
            "text": f"Lot #{self.queue_index + 1}: {self.current_player['name']} ({self.current_player.get('displaySet', self.current_player['setCode'])}) — Base ₹{self.current_player['basePriceLakh']}L",
            "ts": int(time.time()),
        })
        await self.broadcast()
        self.schedule_ai_bid()

    def schedule_ai_bid(self):
        if self._ai_task and not self._ai_task.done():
            self._ai_task.cancel()
        if self.settings["aiEnabled"] and self.phase == "bidding" and self.current_player:
            self._ai_task = asyncio.create_task(self._ai_bid_worker())

    async def _ai_bid_worker(self):
        try:
            delay = random.uniform(1.1, 2.5)
            await asyncio.sleep(delay)
            if self.phase != "bidding" or not self.current_player:
                return
            player = self.current_player
            next_bid = (
                player["basePriceLakh"]
                if self.highest_bidder is None
                else self.current_bid_lakh + get_bid_increment(self.current_bid_lakh)
            )
            candidates = []
            for code, team in self.teams.items():
                if team["ownerId"] is not None:
                    continue
                if code == self.highest_bidder:
                    continue
                ok, _ = can_team_bid(team, player, next_bid)
                if not ok:
                    continue
                val = compute_ai_valuation(team, player, self.seed)
                if next_bid <= val:
                    candidates.append((code, val - next_bid))
            if candidates:
                # Weighted pick favoring teams with higher remaining headroom
                candidates.sort(key=lambda x: x[1], reverse=True)
                top = candidates[:3]
                chosen_code = random.choice(top)[0]
                await self.place_bid(chosen_code, is_ai=True)
        except asyncio.CancelledError:
            pass

    async def place_bid(self, team_code: str, is_ai: bool = False) -> tuple[bool, str]:
        if self.phase != "bidding" or not self.current_player:
            return False, "Auction is not currently accepting bids"
        team = self.teams.get(team_code)
        if not team:
            return False, "Invalid team"
        if self.highest_bidder == team_code:
            return False, "You already hold the highest bid"

        bid_lakh = (
            self.current_player["basePriceLakh"]
            if self.highest_bidder is None
            else self.current_bid_lakh + get_bid_increment(self.current_bid_lakh)
        )
        ok, reason = can_team_bid(team, self.current_player, bid_lakh)
        if not ok:
            return False, reason

        self.current_bid_lakh = bid_lakh
        self.highest_bidder = team_code
        self.time_left = max(8, min(self.settings["bidTimer"], 12))
        self.bid_log.append({
            "type": "bid",
            "teamCode": team_code,
            "isAi": is_ai,
            "amountLakh": bid_lakh,
            "text": f"{team_code} bids ₹{bid_lakh}L" + (" (AI)" if is_ai else ""),
            "ts": int(time.time()),
        })
        await self.broadcast()
        self.schedule_ai_bid()
        return True, ""

    async def finalize_current_player(self, fast: bool = False):
        if not self.current_player:
            return
        player = self.current_player
        if self.highest_bidder:
            team = self.teams[self.highest_bidder]
            price = self.current_bid_lakh
            team["purseLakh"] -= price
            record = {
                "playerId": player["id"],
                "name": player["name"],
                "specialism": player["specialism"],
                "country": player["country"],
                "isOverseas": player["isOverseas"],
                "priceLakh": price,
                "setCode": player.get("displaySet", player["setCode"]),
                "teamCode": team["code"],
            }
            team["bought"].append(record)
            self.sold_players.append(record)
            self.last_result = {
                "status": "SOLD",
                "playerName": player["name"],
                "teamCode": team["code"],
                "priceLakh": price,
            }
            self.bid_log.append({
                "type": "sold",
                "teamCode": team["code"],
                "amountLakh": price,
                "text": f"SOLD! {player['name']} → {team['code']} for ₹{price}L",
                "ts": int(time.time()),
            })
        else:
            unsold_rec = {
                "playerId": player["id"],
                "name": player["name"],
                "specialism": player["specialism"],
                "country": player["country"],
                "isOverseas": player["isOverseas"],
                "basePriceLakh": player["basePriceLakh"],
                "setCode": player.get("displaySet", player["setCode"]),
            }
            self.unsold_players.append(unsold_rec)
            self.last_result = {
                "status": "UNSOLD",
                "playerName": player["name"],
                "basePriceLakh": player["basePriceLakh"],
            }
            self.bid_log.append({
                "type": "unsold",
                "text": f"UNSOLD: {player['name']} (Base ₹{player['basePriceLakh']}L)",
                "ts": int(time.time()),
            })

        self.phase = "result_pause"
        await self.broadcast()
        await asyncio.sleep(0.5 if fast else 2.4)
        if self.phase == "result_pause":
            await self.advance_player()

    async def reset_to_lobby(self):
        self.stop_tasks()
        self.phase = "lobby"
        self.queue = []
        self.queue_index = -1
        self.current_player = None
        self.current_bid_lakh = 0
        self.highest_bidder = None
        self.time_left = 0
        self.sold_players = []
        self.unsold_players = []
        self.pending_requests = {}
        self.accepted_requests = {}
        self.bid_log = []
        self.is_accelerated = False
        self.last_result = None
        for code, t in self.teams.items():
            owner_id = t["ownerId"]
            owner_name = t["ownerName"]
            template = next(x for x in TEAMS_TEMPLATE if x["code"] == code)
            self.teams[code] = copy.deepcopy(template)
            self.teams[code]["bought"] = []
            self.teams[code]["ownerId"] = owner_id
            self.teams[code]["ownerName"] = owner_name
        await self.add_chat("System", "Room reset to lobby by host.", system=True)
        await self.broadcast()

    async def start_accelerated_round(self, mode: str = "auto") -> tuple[bool, str]:
        if mode == "requested" or (mode == "auto" and self.accepted_requests):
            if not self.accepted_requests:
                return False, "No host-accepted players yet for the Accelerated Round."
            sold_ids = {s["playerId"] for s in self.sold_players}
            target_ids = [pid for pid in self.accepted_requests.keys() if pid in PLAYERS_BY_ID and pid not in sold_ids]
            if not target_ids:
                return False, "All accepted players are already sold."
            self.accepted_requests = {}
            label = f"Accelerated Round started with {len(target_ids)} host-accepted player(s)!"
        else:
            if not self.unsold_players:
                return False, "No unsold players yet for the Accelerated Round."
            target_ids = [u["playerId"] for u in self.unsold_players if u["playerId"] in PLAYERS_BY_ID]
            self.unsold_players = []
            label = f"Accelerated Round started with {len(target_ids)} unsold player(s)!"

        if self._ai_task and not self._ai_task.done():
            self._ai_task.cancel()
        self.queue = [copy.deepcopy(PLAYERS_BY_ID[pid]) for pid in target_ids]
        for p in self.queue:
            p["displaySet"] = "ACC"
            p["displaySetName"] = "Accelerated Round"
            p["isMarquee"] = p["id"] in self.custom_marquee_ids
        self.queue_index = -1
        self.is_accelerated = True
        await self.add_chat("Auctioneer", label, system=True)
        await self.advance_player()
        if not self._loop_task or self._loop_task.done():
            self._loop_task = asyncio.create_task(self.auction_tick_loop())
        return True, ""

    async def auction_tick_loop(self):
        try:
            while True:
                await asyncio.sleep(1)
                if self.phase == "bidding":
                    if self.time_left > 0:
                        self.time_left -= 1
                        await self.broadcast({"type": "tick", "timeLeft": self.time_left})
                    if self.time_left <= 0:
                        if self._ai_task and not self._ai_task.done():
                            self._ai_task.cancel()
                        await self.finalize_current_player()
        except asyncio.CancelledError:
            pass


ROOMS: Dict[str, AuctionRoom] = {}


async def handle_index(request):
    return web.FileResponse(STATIC_DIR / "index.html")


async def handle_teams(request):
    return web.json_response(TEAMS_TEMPLATE)


async def handle_players(request):
    return web.json_response(PLAYERS_DATA)


async def handle_rooms(request):
    public_rooms = [r.summary() for r in ROOMS.values() if r.is_public]
    return web.json_response(public_rooms)


async def handle_ws(request):
    ws = web.WebSocketResponse()
    await ws.prepare(request)

    client_id = gen_code(10)
    current_room: Optional[AuctionRoom] = None

    async def send_err(msg: str):
        await ws.send_str(json.dumps({"type": "error", "message": msg}))

    try:
        async for msg in ws:
            if msg.type != WSMsgType.TEXT:
                continue
            try:
                data = json.loads(msg.data)
            except Exception:
                continue

            action = data.get("action")

            if action == "create_room":
                if current_room:
                    await current_room.remove_client(client_id)
                code = gen_code(6)
                while code in ROOMS:
                    code = gen_code(6)
                player_name = (data.get("playerName") or "Host").strip()[:24] or "Host"
                room_name = (data.get("roomName") or f"{player_name}'s IPL 2027 Room").strip()[:40]
                is_public = bool(data.get("isPublic", True))
                room = AuctionRoom(code, room_name, is_public, client_id, player_name)
                if "bidTimer" in data:
                    room.settings["bidTimer"] = max(6, min(30, int(data["bidTimer"])))
                if "aiEnabled" in data:
                    room.settings["aiEnabled"] = bool(data["aiEnabled"])
                if data.get("auctionMode") in ("marquee_first", "official_sets"):
                    room.settings["auctionMode"] = data["auctionMode"]
                else:
                    room.settings["auctionMode"] = "official_sets"
                ROOMS[code] = room
                room.clients[client_id] = {
                    "ws": ws,
                    "name": player_name,
                    "teamCode": None,
                    "isSpectator": False,
                }
                current_room = room
                await ws.send_str(json.dumps({"type": "joined", "clientId": client_id, "roomCode": code}))
                await room.add_chat("System", f"{player_name} created room {code}.", system=True)
                await room.broadcast()

            elif action == "join_room":
                code = (data.get("roomCode") or "").strip().upper()
                room = ROOMS.get(code)
                if not room:
                    await send_err(f"Room '{code}' not found.")
                    continue
                if current_room and current_room is not room:
                    await current_room.remove_client(client_id)
                player_name = (data.get("playerName") or "Manager").strip()[:24] or "Manager"
                room.clients[client_id] = {
                    "ws": ws,
                    "name": player_name,
                    "teamCode": None,
                    "isSpectator": False,
                }
                current_room = room
                await ws.send_str(json.dumps({"type": "joined", "clientId": client_id, "roomCode": code}))
                await room.add_chat("System", f"{player_name} joined the room.", system=True)
                await room.broadcast()

            elif not current_room:
                await send_err("Join or create a room first.")

            elif action == "select_team":
                team_code = data.get("teamCode")
                client = current_room.clients.get(client_id)
                if not client:
                    continue
                # Release old team
                if client["teamCode"] and client["teamCode"] in current_room.teams:
                    old = current_room.teams[client["teamCode"]]
                    if old["ownerId"] == client_id:
                        old["ownerId"] = None
                        old["ownerName"] = None
                if team_code == "SPECTATOR":
                    client["teamCode"] = None
                    client["isSpectator"] = True
                elif team_code in current_room.teams:
                    t = current_room.teams[team_code]
                    if t["ownerId"] and t["ownerId"] != client_id:
                        await send_err(f"{team_code} is already claimed by {t['ownerName']}.")
                        continue
                    t["ownerId"] = client_id
                    t["ownerName"] = client["name"]
                    client["teamCode"] = team_code
                    client["isSpectator"] = False
                await current_room.broadcast()

            elif action == "update_settings":
                if current_room.host_id != client_id:
                    await send_err("Only the host can change room settings.")
                    continue
                if current_room.phase != "lobby":
                    await send_err("Settings can only be changed in the lobby.")
                    continue
                if "bidTimer" in data:
                    current_room.settings["bidTimer"] = max(6, min(30, int(data["bidTimer"])))
                if "aiEnabled" in data:
                    current_room.settings["aiEnabled"] = bool(data["aiEnabled"])
                if data.get("auctionMode") in ("marquee_first", "official_sets"):
                    current_room.settings["auctionMode"] = data["auctionMode"]
                if isinstance(data.get("marqueeIds"), list):
                    valid_ids = {int(x) for x in data["marqueeIds"] if int(x) in PLAYERS_BY_ID}
                    if valid_ids:
                        current_room.custom_marquee_ids = valid_ids
                await current_room.broadcast()

            elif action == "start_auction":
                if current_room.host_id != client_id:
                    await send_err("Only the host can start the auction.")
                    continue
                if current_room.phase != "lobby":
                    continue
                await current_room.start_auction()

            elif action == "bid":
                client = current_room.clients.get(client_id)
                if not client or not client["teamCode"]:
                    await send_err("Select a franchise to place bids.")
                    continue
                ok, reason = await current_room.place_bid(client["teamCode"], is_ai=False)
                if not ok:
                    await send_err(reason)

            elif action == "toggle_pause":
                if current_room.host_id != client_id:
                    await send_err("Only the host can pause/resume.")
                    continue
                if current_room.phase == "bidding":
                    current_room.phase = "paused"
                    if current_room._ai_task and not current_room._ai_task.done():
                        current_room._ai_task.cancel()
                    await current_room.add_chat("System", "Auction paused by host.", system=True)
                    await current_room.broadcast()
                elif current_room.phase == "paused":
                    current_room.phase = "bidding"
                    await current_room.add_chat("System", "Auction resumed.", system=True)
                    await current_room.broadcast()
                    current_room.schedule_ai_bid()

            elif action == "skip_player":
                if current_room.host_id != client_id:
                    await send_err("Only the host can skip a player.")
                    continue
                if current_room.phase in ("bidding", "paused"):
                    if current_room._ai_task and not current_room._ai_task.done():
                        current_room._ai_task.cancel()
                    await current_room.finalize_current_player(fast=True)
                elif current_room.phase == "result_pause":
                    await current_room.advance_player()

            elif action == "accelerated_round":
                if current_room.host_id != client_id:
                    await send_err("Only the host can start the accelerated round.")
                    continue
                mode = data.get("mode", "auto")
                ok, reason = await current_room.start_accelerated_round(mode=mode)
                if not ok:
                    await send_err(reason)

            elif action == "request_player":
                client = current_room.clients.get(client_id)
                pid = data.get("playerId")
                if not client or not isinstance(pid, int) or pid not in PLAYERS_BY_ID:
                    continue
                sold_ids = {s["playerId"] for s in current_room.sold_players}
                if pid in sold_ids:
                    await send_err("That player is already sold.")
                    continue
                if pid in current_room.accepted_requests:
                    await send_err("That player is already accepted by the host.")
                    continue
                tag = client["teamCode"] or client["name"]
                req_set = current_room.pending_requests.setdefault(pid, set())
                if tag in req_set:
                    req_set.remove(tag)
                    if not req_set:
                        current_room.pending_requests.pop(pid, None)
                else:
                    req_set.add(tag)
                    await current_room.add_chat("System", f"{tag} requested {PLAYERS_BY_ID[pid]['name']} (pending host approval).", system=True)
                await current_room.broadcast()

            elif action == "accept_request":
                if current_room.host_id != client_id:
                    await send_err("Only the host can accept player requests.")
                    continue
                pid = data.get("playerId")
                if not isinstance(pid, int) or pid not in current_room.pending_requests:
                    continue
                teams_set = current_room.pending_requests.pop(pid)
                acc_set = current_room.accepted_requests.setdefault(pid, set())
                acc_set.update(teams_set)
                await current_room.add_chat("System", f"Host accepted {PLAYERS_BY_ID[pid]['name']} for the Accelerated Round.", system=True)
                await current_room.broadcast()

            elif action == "reject_request":
                if current_room.host_id != client_id:
                    await send_err("Only the host can reject player requests.")
                    continue
                pid = data.get("playerId")
                if not isinstance(pid, int) or pid not in current_room.pending_requests:
                    continue
                current_room.pending_requests.pop(pid, None)
                await current_room.add_chat("System", f"Host declined request for {PLAYERS_BY_ID[pid]['name']}.", system=True)
                await current_room.broadcast()

            elif action == "end_auction":
                if current_room.host_id != client_id:
                    await send_err("Only the host can end the auction.")
                    continue
                if current_room.phase == "finished":
                    await current_room.reset_to_lobby()
                else:
                    current_room.phase = "finished"
                    current_room.stop_tasks()
                    await current_room.add_chat("Auctioneer", "Auction ended by host.", system=True)
                    await current_room.broadcast()

            elif action == "reset_lobby":
                if current_room.host_id != client_id:
                    await send_err("Only the host can reset to lobby.")
                    continue
                await current_room.reset_to_lobby()

            elif action == "chat":
                client = current_room.clients.get(client_id)
                text = (data.get("text") or "").strip()
                if client and text:
                    await current_room.add_chat(client["name"], text, client["teamCode"])

    finally:
        if current_room:
            await current_room.remove_client(client_id)
            if not current_room.clients and current_room.code in ROOMS:
                ROOMS.pop(current_room.code, None)

    return ws


def create_app() -> web.Application:
    app = web.Application()
    app.router.add_get("/", handle_index)
    app.router.add_get("/api/teams", handle_teams)
    app.router.add_get("/api/players", handle_players)
    app.router.add_get("/api/rooms", handle_rooms)
    app.router.add_get("/ws", handle_ws)
    app.router.add_static("/static", STATIC_DIR)
    return app


if __name__ == "__main__":
    STATIC_DIR.mkdir(exist_ok=True)
    port = int(os.environ.get("PORT", 8080))
    print(f"Starting TATA IPL 2027 Mini Auction server at http://localhost:{port}")
    web.run_app(create_app(), host="0.0.0.0", port=port)
