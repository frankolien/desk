import Foundation
import Testing

@testable import DeskUI

@Suite("Chart viewport")
struct ChartViewportTests {
    @Test("A new window shows the newest candles with room after the last")
    func startsAtLatest() {
        let window = ChartViewport(total: 300, visible: 60)
        #expect(window.isAtLatest)
        #expect(window.range.upperBound == 300)
        #expect(window.end > 300)
        #expect(window.range.count <= 60)
    }

    @Test("A pan moves by fractions of a candle and stops at the oldest")
    func pansFractionally() {
        var window = ChartViewport(total: 300, visible: 60)
        let before = window.end
        window.pan(bySlots: 0.25)
        #expect(window.end == before - 0.25)
        #expect(!window.isAtLatest || window.end >= 300)
        window.pan(bySlots: 10_000)
        #expect(window.start == 0)
        #expect(window.showsOldest)
        #expect(window.range.lowerBound == 0)
    }

    @Test("A pan forward cannot run the newest candle off the left")
    func stopsPastTheNewest() {
        var window = ChartViewport(total: 300, visible: 60)
        window.pan(bySlots: -10_000)
        #expect(window.end <= 300 + 60 * 0.4 + 0.001)
        #expect(!window.range.isEmpty)
    }

    @Test("A zoom keeps the candle under the fingers where it was")
    func zoomHoldsItsAnchor() {
        var window = ChartViewport(total: 300, visible: 60)
        window.pan(bySlots: 100)
        let held = window.start + window.visible * 0.25
        window.zoom(by: 2, anchor: 0.25)
        #expect(window.visible == 30)
        #expect(abs(window.start + window.visible * 0.25 - held) < 0.000_1)
    }

    @Test("Zoom stays between a readable few and everything loaded")
    func zoomIsBounded() {
        var window = ChartViewport(total: 100, visible: 60)
        window.zoom(by: 1_000, anchor: 0.5)
        #expect(window.visible == ChartViewport.fewest)
        window.zoom(by: 0.000_1, anchor: 0.5)
        #expect(window.visible <= 120)
    }

    @Test("A new candle keeps a window at the latest there, and leaves a panned one alone")
    func followsNewCandles() {
        var latest = ChartViewport(total: 300, visible: 60)
        latest.update(total: 301)
        #expect(latest.isAtLatest)
        #expect(latest.range.upperBound == 301)

        var panned = ChartViewport(total: 300, visible: 60)
        panned.pan(bySlots: 80)
        let first = panned.range.lowerBound
        panned.update(total: 400, prepended: 100)
        #expect(panned.range.lowerBound == first + 100)
    }

    @Test("A candle's x and the candle under an x agree")
    func roundTrips() {
        var window = ChartViewport(total: 300, visible: 50)
        window.pan(bySlots: 33.4)
        for index in window.range {
            let x = window.x(Double(index), width: 320)
            #expect(window.index(atX: x, width: 320) == index)
        }
    }

    @Test("An empty series does not divide by zero")
    func empty() {
        let window = ChartViewport(total: 0)
        #expect(window.range.isEmpty)
        #expect(window.slot(width: 300).isFinite)
    }
}

@Suite("Chart sampling")
struct ChartSamplerTests {
    @Test("A short series is left alone")
    func shortSeries() {
        let samples = ChartSampler.decimate([1, 2, 3], columns: 300)
        #expect(samples.map(\.value) == [1, 2, 3])
        #expect(samples.map(\.index) == [0, 1, 2])
    }

    @Test("A long series keeps its ends and every spike, in order")
    func keepsExtremes() {
        var values = (0..<10_000).map { sin(Double($0) / 300) }
        values[4_321] = 9
        values[7_777] = -9
        let samples = ChartSampler.decimate(values, columns: 200)
        #expect(samples.count <= 402)
        #expect(samples.first?.index == 0)
        #expect(samples.last?.index == 9_999)
        #expect(samples.contains { $0.index == 4_321 && $0.value == 9 })
        #expect(samples.contains { $0.index == 7_777 && $0.value == -9 })
        #expect(zip(samples, samples.dropFirst()).allSatisfy { $0.index < $1.index })
    }

    @Test("Resampling keeps the ends and the count asked for")
    func resamples() {
        let shape = ChartSampler.resample([0, 10, 0], count: 5)
        #expect(shape == [0, 5, 10, 5, 0])
        #expect(ChartSampler.resample([4], count: 3) == [4, 4, 4])
    }
}

@Suite("Time axis")
struct TimeAxisTests {
    private let utc = TimeZone(identifier: "UTC")!
    private let lagos = TimeZone(identifier: "Africa/Lagos")!

    @Test("An hour of minutes is labelled on round minutes")
    func hour() {
        let start = 1_795_000_020.0
        let ticks = TimeAxis.ticks(from: start, to: start + 3_600, maxCount: 4, timeZone: utc)
        #expect(!ticks.isEmpty)
        #expect(ticks.count <= 5)
        #expect(ticks.allSatisfy { $0.time.truncatingRemainder(dividingBy: 900) == 0 })
        #expect(ticks.allSatisfy { $0.label.contains(":") })
    }

    @Test("Days are cut at the reader's midnight, not UTC's")
    func localMidnight() {
        let start = 1_795_000_000.0
        let ticks = TimeAxis.ticks(from: start, to: start + 86_400 * 6, maxCount: 4, timeZone: lagos)
        #expect(!ticks.isEmpty)
        for tick in ticks {
            let local = Int(tick.time) + lagos.secondsFromGMT(for: Date(timeIntervalSince1970: tick.time))
            #expect(local % 86_400 == 0)
            #expect(!tick.label.contains(":"))
        }
    }

    @Test("Never more labels than fit")
    func bounded() {
        let ticks = TimeAxis.ticks(from: 0, to: 86_400 * 3_650, maxCount: 4, timeZone: utc)
        #expect(ticks.count <= 6)
        #expect(TimeAxis.ticks(from: 10, to: 10, maxCount: 4, timeZone: utc).isEmpty)
    }

    @Test("Years of history are labelled with the year, never a date that could be a day")
    func years() {
        let ticks = TimeAxis.ticks(from: 1_640_000_000, to: 1_795_000_000, maxCount: 4, timeZone: utc)
        #expect(!ticks.isEmpty)
        #expect(ticks.allSatisfy { $0.label.count == 4 && Int($0.label) != nil })
        let months = TimeAxis.ticks(from: 1_740_000_000, to: 1_795_000_000, maxCount: 4, timeZone: utc)
        #expect(months.allSatisfy { $0.label.hasSuffix("2025") || $0.label.hasSuffix("2026") })
    }

    @Test("A reading is to the minute inside a day and to the day beyond")
    func stamps() {
        #expect(TimeAxis.stamp(1_795_000_000, bar: 900, timeZone: utc).contains(":"))
        #expect(!TimeAxis.stamp(1_795_000_000, bar: 86_400, timeZone: utc).contains(":"))
    }
}
