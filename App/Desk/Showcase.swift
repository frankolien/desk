import Foundation

/// Every surface is on. The flags stay as names so a screen can still ask, and so one of
/// them can be turned off again in one place if a mainnet test says it must.
enum Showcase {
    /// .nad names are Monad's: off while Desk is told as a general app (21 Nov 2026).
    static let nadNames = false
    static let spotTrading = true
    static let smartMoney = true
    static let marketChat = true
    static let perplSiteLinks = true
    static let signalsExtras = true
    static let openOrders = true
    static let news = true
}
