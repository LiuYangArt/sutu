@MainActor
enum HistorySequenceGenerator {
    private static var current = 0

    static func next() -> Int {
        current += 1
        return current
    }
}
