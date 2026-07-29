import XCTest
@testable import Steward

/// The concurrency cap behind the sidebar's `gh` fan-out (f-227): `AsyncSemaphore` must never let more
/// than its slot count run at once, and must eventually run everything handed to it.
final class AsyncSemaphoreTests: XCTestCase {
    /// Tracks how many slot-holders are active at once and the peak seen.
    private actor Meter {
        private(set) var active = 0
        private(set) var peak = 0
        private(set) var completed = 0
        func enter() { active += 1; peak = max(peak, active) }
        func leave() { active -= 1; completed += 1 }
    }

    /// With a cap of 3 and 30 tasks contending, no more than 3 ever hold a slot simultaneously, and all
    /// 30 complete.
    func testNeverExceedsCapAndRunsEverything() async {
        let sem = AsyncSemaphore(3)
        let meter = Meter()
        await withTaskGroup(of: Void.self) { group in
            for _ in 0..<30 {
                group.addTask {
                    await sem.withSlot {
                        await meter.enter()
                        try? await Task.sleep(for: .milliseconds(5))
                        await meter.leave()
                    }
                }
            }
        }
        let peak = await meter.peak
        let completed = await meter.completed
        XCTAssertLessThanOrEqual(peak, 3, "cap exceeded")
        XCTAssertGreaterThan(peak, 1, "cap never engaged — test isn't exercising contention")
        XCTAssertEqual(completed, 30)
    }

    /// A cap of 1 serializes: the peak is exactly 1.
    func testCapOfOneSerializes() async {
        let sem = AsyncSemaphore(1)
        let meter = Meter()
        await withTaskGroup(of: Void.self) { group in
            for _ in 0..<10 {
                group.addTask {
                    await sem.withSlot {
                        await meter.enter()
                        try? await Task.sleep(for: .milliseconds(2))
                        await meter.leave()
                    }
                }
            }
        }
        let peak = await meter.peak
        let completed = await meter.completed
        XCTAssertEqual(peak, 1)
        XCTAssertEqual(completed, 10)
    }

    /// `withSlot` releases the slot even when the body throws, so a later acquirer isn't blocked out.
    func testSlotReleasedOnThrow() async {
        let sem = AsyncSemaphore(1)
        struct Boom: Error {}
        do {
            try await sem.withSlot { throw Boom() }
            XCTFail("should have thrown")
        } catch {}
        // If the slot leaked, this second acquire would hang forever (the test would time out).
        let ran = await sem.withSlot { true }
        XCTAssertTrue(ran)
    }
}
