enum DepthMatch: Equatable {
    case matched
    case retry
    case mismatch

    static func evaluate(samples: [DepthTemplate], reference: DepthTemplate) -> Self {
        guard samples.count == 12, reference.isValid, let first = samples.first,
              samples.allSatisfy({ first.distance(to: $0) <= 0.012 }),
              let average = DepthTemplate(averaging: samples) else { return .retry }

        let distances = samples.map { $0.distance(to: reference) }
        let frameLimit: Float = 0.019
        let averageLimit: Float = 0.017
        if distances.allSatisfy({ $0 < frameLimit }), average.distance(to: reference) < averageLimit {
            return .matched
        }

        // On a failed scan, distinguish frames that disagree at either decision boundary.
        for limit in [frameLimit, averageLimit] {
            if distances.contains(where: { $0 < limit }), distances.contains(where: { $0 >= limit }) {
                return .retry
            }
        }
        return .mismatch
    }
}
