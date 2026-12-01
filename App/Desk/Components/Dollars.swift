import DeskMoney
import Foundation

/// The one balance is shown as dollars: "$12.40", and "+$3.10" or "−$3.10" for a change.
extension Money {
    var dollars: String { (isNegative ? "−" : "") + "$" + magnitude.display() }
    var signedDollars: String { (isNegative ? "−" : "+") + "$" + magnitude.display() }
}

func signedDollarText(_ value: Double) -> String {
    (value < 0 ? "−" : "+") + "$" + String(format: "%.2f", abs(value))
}
