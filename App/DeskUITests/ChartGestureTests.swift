import XCTest

/// The chart under a real finger: a sideways drag moves candles or reads the line, an up-and-down
/// one still scrolls the page, a pinch zooms, and the swipe back from the edge still goes back.
final class ChartGestureTests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
    }

    private func launch(mode: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-network", "mainnet", "-stage", "market", "-open-detail", "-no-permission-asks",
                               "-desk.perpsIntro.seen", "YES", "-desk.chart.mode", mode]
        app.launch()
        return app
    }

    /// The chart, once it has candles. Its identifier says what it is showing:
    /// chart.<mode>.<candles on screen>.<latest or earlier>.<points read>.
    private func chart(_ app: XCUIApplication) -> XCUIElement {
        let chart = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'chart.'")).firstMatch
        XCTAssertTrue(chart.waitForExistence(timeout: 30), "no chart appeared")
        let loaded = NSPredicate(format: "label CONTAINS 'Last price'")
        XCTAssertEqual(XCTWaiter.wait(for: [expectation(for: loaded, evaluatedWith: chart)], timeout: 30), .completed, "the chart never got candles")
        return chart
    }

    private func state(_ chart: XCUIElement) -> (visible: Int, place: String, read: Int) {
        let parts = chart.identifier.split(separator: ".")
        XCTAssertEqual(parts.count, 5, "unexpected chart identifier \(chart.identifier)")
        return (Int(parts[2]) ?? 0, String(parts[3]), Int(parts[4]) ?? 0)
    }

    private func drag(_ chart: XCUIElement, from: CGVector, to: CGVector, hold: TimeInterval = 0.05) {
        chart.coordinate(withNormalizedOffset: from)
            .press(forDuration: hold, thenDragTo: chart.coordinate(withNormalizedOffset: to), withVelocity: .slow, thenHoldForDuration: 0.2)
    }

    func testDraggingCandlesSidewaysShowsEarlierOnesAndStaysOnThePage() {
        let app = launch(mode: "candles")
        let chart = chart(app)
        XCTAssertEqual(state(chart).place, "latest")
        drag(chart, from: CGVector(dx: 0.25, dy: 0.4), to: CGVector(dx: 0.8, dy: 0.4))
        XCTAssertTrue(chart.exists, "dragging the chart left the page")
        XCTAssertEqual(state(chart).place, "earlier", "the candles did not move")
        let back = app.buttons["Back to the latest price"]
        XCTAssertTrue(back.waitForExistence(timeout: 3), "nothing offers the way back to the latest price")
        // The button answers with the whole chart as its frame, so the tap is aimed at where it
        // is drawn: left of the price scale, at the foot of the price pane.
        chart.coordinate(withNormalizedOffset: CGVector(dx: 0.78, dy: 0.655)).tap()
        let latest = NSPredicate(format: "identifier CONTAINS '.latest.'")
        XCTAssertEqual(XCTWaiter.wait(for: [expectation(for: latest, evaluatedWith: chart)], timeout: 3), .completed,
                       "the button did not bring the latest price back: \(chart.identifier)")
    }

    func testPinchingCandlesZooms() {
        let app = launch(mode: "candles")
        let chart = chart(app)
        let before = state(chart).visible
        chart.pinch(withScale: 2, velocity: 1.5)
        XCTAssertLessThan(state(chart).visible, before, "pinching out did not zoom in")
        let zoomed = state(chart).visible
        chart.pinch(withScale: 0.5, velocity: -1.5)
        XCTAssertGreaterThan(state(chart).visible, zoomed, "pinching in did not zoom out")
    }

    func testDraggingTheLineSidewaysReadsIt() {
        let app = launch(mode: "line")
        let chart = chart(app)
        XCTAssertEqual(state(chart).read, 0)
        drag(chart, from: CGVector(dx: 0.3, dy: 0.5), to: CGVector(dx: 0.75, dy: 0.5))
        XCTAssertTrue(chart.exists, "dragging the line left the page")
        XCTAssertGreaterThan(state(chart).read, 3, "a drag across the line read nothing")
    }

    func testHoldingThenDraggingReadsCandlesWithoutMovingThem() {
        let app = launch(mode: "candles")
        let chart = chart(app)
        drag(chart, from: CGVector(dx: 0.3, dy: 0.4), to: CGVector(dx: 0.6, dy: 0.5), hold: 0.5)
        XCTAssertEqual(state(chart).place, "latest", "a hold and drag moved the candles")
        XCTAssertGreaterThan(state(chart).read, 1, "a hold and drag read nothing")
    }

    func testDraggingUpOnTheChartStillScrollsThePage() {
        let app = launch(mode: "candles")
        let chart = chart(app)
        let top = chart.frame.minY
        drag(chart, from: CGVector(dx: 0.5, dy: 0.7), to: CGVector(dx: 0.5, dy: -0.4))
        XCTAssertLessThan(chart.frame.minY, top - 40, "the page did not scroll under a finger that started on the chart")
        XCTAssertEqual(state(chart).place, "latest", "an upward drag moved the candles")
    }

    func testSwipeFromTheEdgeStillGoesBackOverTheChart() {
        let app = launch(mode: "candles")
        let chart = chart(app)
        let y = chart.frame.midY / app.frame.height
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: y))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: y)), withVelocity: .fast, thenHoldForDuration: 0)
        let gone = NSPredicate(format: "exists == false")
        XCTAssertEqual(XCTWaiter.wait(for: [expectation(for: gone, evaluatedWith: chart)], timeout: 4), .completed, "the edge swipe did not go back")
    }
}
