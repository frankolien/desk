import XCTest

/// A trader's half sheet: Follow answers, and the sheet hands on to the full profile and to a
/// position's own page. Reads live data for a wallet that has held a perp for weeks.
final class TraderPeekTests: XCTestCase {
    private let whale = "0x15a4f009bb324a3fb9e36137136b201e3fe0dfdb"

    override func setUp() {
        continueAfterFailure = false
    }

    private func openPeek() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-network", "mainnet", "signals", "-top-traders", "-peek-trader", whale]
        app.launch()
        XCTAssertTrue(app.buttons["Full profile"].waitForExistence(timeout: 40), "the trader's sheet never appeared")
        return app
    }

    func testFollowAnswersAndCanBeTakenBack() {
        let app = openPeek()
        // By its identifier: "Following" is also a section of the screen behind the sheet.
        let follow = app.buttons["trader-peek-follow"]
        XCTAssertTrue(follow.waitForExistence(timeout: 5))
        if follow.label == "Following" { follow.tap() }
        XCTAssertEqual(follow.label, "Follow")
        follow.tap()
        XCTAssertEqual(follow.label, "Following", "Follow did not take")
        follow.tap()
        XCTAssertEqual(follow.label, "Follow", "Following could not be taken back")
    }

    func testFullProfileOpensTheWholePage() {
        let app = openPeek()
        app.buttons["Full profile"].tap()
        XCTAssertTrue(app.staticTexts["Closed"].waitForExistence(timeout: 20) || app.buttons["Closed"].waitForExistence(timeout: 5), "the full profile never opened")
        XCTAssertFalse(app.buttons["Full profile"].exists, "the half sheet is still up")
    }

    func testAPositionOpensItsOwnPage() {
        let app = openPeek()
        let held = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Perp on'")).firstMatch
        XCTAssertTrue(held.waitForExistence(timeout: 40), "no open perp was listed")
        held.tap()
        XCTAssertTrue(app.buttons["Trade"].waitForExistence(timeout: 20), "the position's page never opened")
    }
}
