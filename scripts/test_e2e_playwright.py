import asyncio
from playwright.async_api import async_playwright

URL = "http://localhost:8080"


async def run_tests():
    errors = []
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True, channel="msedge")
        ctx_host = await browser.new_context(viewport={"width": 1280, "height": 800})
        ctx_guest = await browser.new_context(viewport={"width": 720, "height": 800})

        host = await ctx_host.new_page()
        guest = await ctx_guest.new_page()

        host.on("pageerror", lambda e: errors.append(f"HOST PAGEERROR: {e}"))
        guest.on("pageerror", lambda e: errors.append(f"GUEST PAGEERROR: {e}"))
        host.on("console", lambda m: errors.append(f"HOST CONSOLE ERROR: {m.text}") if m.type == "error" else None)
        guest.on("console", lambda m: errors.append(f"GUEST CONSOLE ERROR: {m.text}") if m.type == "error" else None)

        # 1. Host opens landing & creates room (AI off for deterministic test)
        await host.goto(URL)
        await host.fill("#create-name", "HostUser")
        await host.fill("#create-room-name", "E2E Test Room")
        await host.uncheck("#create-ai")
        await host.click("#btn-create-room")
        await host.wait_for_selector("#view-lobby.active")
        room_code = (await host.text_content("#lobby-room-code")).strip()
        assert len(room_code) == 6, f"Bad room code: {room_code}"
        print(f"[PASS] Create Room -> {room_code}")

        # 2. Guest refreshes public rooms & joins
        await guest.goto(URL)
        await guest.fill("#join-name", "GuestUser")
        await guest.click("#btn-refresh-rooms")
        await guest.wait_for_selector(".room-item button")
        await guest.click(".room-item button")
        await guest.wait_for_selector("#view-lobby.active")
        print("[PASS] Public Rooms Refresh & Quick Join")

        # 3. Lobby buttons: Copy, Pool, Edit Marquee, Settings, Team Pick, Spectate, Chat
        await host.click("#btn-copy-code")
        await host.click("#btn-open-pool-lobby")
        await host.wait_for_selector("#modal-pool:not(.hidden)")
        await host.fill("#pool-search", "Virat")
        await host.click("#modal-pool .btn-close")
        await host.wait_for_selector("#modal-pool", state="hidden")
        print("[PASS] Lobby View 282 Players Modal")

        await host.click("#btn-edit-marquee")
        await host.wait_for_selector("#modal-marquee:not(.hidden)")
        await host.click("#btn-save-marquee")
        await host.wait_for_selector("#modal-marquee", state="hidden")
        print("[PASS] Edit & Save Marquee Modal")

        await host.select_option("#lobby-timer", "8")
        await host.select_option("#lobby-mode", "official_sets")
        # Host picks CSK, Guest tests Spectate then picks MI
        await host.click(".team-pick-card:has-text('CSK')")
        await guest.click("#btn-spectate")
        await guest.click(".team-pick-card:has-text('MI')")
        await host.wait_for_selector(".team-pick-card:has-text('GuestUser')")
        print("[PASS] Team Pick & Spectate")

        await host.fill("#lobby-chat-input", "Welcome to E2E!")
        await host.click("#lobby-chat-form button[type='submit']")
        await guest.wait_for_selector("#lobby-chat-messages:has-text('Welcome to E2E!')")
        print("[PASS] Lobby Chat")

        # 4. Start Auction
        await host.click("#btn-start-auction")
        await host.wait_for_selector("#view-auction.active")
        await guest.wait_for_selector("#view-auction.active")
        p1_name = (await host.text_content("#p-name")).strip()
        assert p1_name == "Bevon Jacobs", f"Expected Bevon Jacobs first, got {p1_name}"
        print(f"[PASS] Start Auction -> Lot 1: {p1_name}")

        # 5. Bid buttons (Host CSK bids, then Guest MI outbids)
        await host.click("#btn-place-bid")
        await guest.wait_for_selector("#p-highest-bidder:has-text('CSK')")
        await guest.click("#btn-place-bid")
        await host.wait_for_selector("#p-highest-bidder:has-text('MI')")
        print("[PASS] Live Multiplayer Bidding (CSK -> MI)")

        # 6. Sound toggle, My Team (Retained List), All Teams, Player Pool
        await host.click("#btn-sound-toggle")
        assert "Muted" in (await host.text_content("#btn-sound-toggle"))
        await host.click("#btn-sound-toggle")
        assert "Sound On" in (await host.text_content("#btn-sound-toggle"))
        print("[PASS] Sound Toggle")

        await host.click("#btn-my-team")
        await host.wait_for_selector("#modal-squad:not(.hidden)")
        await host.click("#modal-squad button:has-text('Retained List')")
        await host.wait_for_selector("#modal-squad:has-text('Ruturaj Gaikwad')")
        await host.click("#modal-squad .btn-close")
        print("[PASS] My Team & Retained List Modal")

        await guest.click("#btn-all-teams")
        await guest.wait_for_selector("#modal-all-teams:not(.hidden)")
        await guest.click("#modal-all-teams .btn-close")
        print("[PASS] All Teams Modal")

        await host.click("#btn-open-pool")
        await host.wait_for_selector("#modal-pool:not(.hidden)")
        await host.select_option("#pool-role", "BOWLER")
        await host.select_option("#pool-status", "Capped")
        await host.click("#modal-pool .btn-close")
        print("[PASS] Arena Player Pool Filters")

        # 7. Pause & Resume
        await host.click("#btn-pause")
        await host.wait_for_selector("#btn-pause:has-text('Resume')")
        await host.click("#btn-pause")
        await host.wait_for_selector("#btn-pause:has-text('Pause')")
        print("[PASS] Pause & Resume")

        # 8. Skip Lot
        await host.click("#btn-skip")
        await host.wait_for_function("document.getElementById('p-name').textContent.trim() === 'Daryl Mitchell'")
        print("[PASS] Skip Lot -> Daryl Mitchell")

        # 9. Guest Requests Player -> Verify Accept is hidden for Guest, visible for Host
        await guest.click("#btn-open-request")
        await guest.wait_for_selector("#modal-request:not(.hidden)")
        await guest.fill("#request-search", "Ben Stokes")
        await guest.click("#request-table-wrap tr:has-text('Ben Stokes') button")
        await guest.wait_for_selector("#requested-chips-wrap:has-text('Ben Stokes')")
        guest_accept_count = await guest.locator("#requested-chips-wrap button:has-text('Accept')").count()
        assert guest_accept_count == 0, "Guest should NOT see Accept button!"
        await guest.click("#modal-request .btn-close")
        print("[PASS] Guest Request Player (Accept hidden for non-host)")

        # Host opens Request modal, sees Accept, accepts Ben Stokes, runs Requested Accelerated
        await host.click("#btn-open-request")
        await host.wait_for_selector("#requested-chips-wrap button:has-text('Accept')")
        await host.click("#requested-chips-wrap button:has-text('Accept')")
        await host.wait_for_selector("#requested-chips-wrap:has-text('Host Accepted')")
        await host.click("#btn-run-requested")
        await host.wait_for_function("document.getElementById('p-name').textContent.trim() === 'Ben Stokes'")
        print("[PASS] Host Accept Request & Start Requested Accelerated Round")

        # 10. Arena Chat
        await guest.fill("#auc-chat-input", "Nice bid!")
        await guest.click("#auc-chat-form button[type='submit']")
        await host.wait_for_selector("#auc-chat-messages:has-text('Nice bid!')")
        print("[PASS] Arena Chat")

        # 11. Accelerated button when 0 unsold/approved -> toast
        await host.click("#btn-accelerated")
        await host.wait_for_selector("#toast-container .toast")
        print("[PASS] Accelerated Empty Toast Feedback")

        # 12. End Auction -> Back to Lobby
        await host.click("#btn-end-auction")
        await host.wait_for_selector("#finished-stage:not(.hidden)")
        assert "Back to Lobby" in (await host.text_content("#btn-end-auction"))
        await host.click("#btn-reset-lobby")
        await host.wait_for_selector("#view-lobby.active")
        await guest.wait_for_selector("#view-lobby.active")
        print("[PASS] End Auction & Reset to Lobby")

        await browser.close()

    if errors:
        print("\nERRORS FOUND:")
        for e in errors:
            print(" -", e)
        raise SystemExit(1)
    else:
        print("\nALL PLAYWRIGHT E2E TESTS PASSED WITH 0 CONSOLE/PAGE ERRORS!")


asyncio.run(run_tests())
