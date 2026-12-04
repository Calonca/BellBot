import Darwin
import Foundation
import os

/// App memory as Xcode's memory gauge reports it: `phys_footprint` from `task_vm_info`.
enum MemoryProbe {
    static func footprint() -> UInt64? {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let result = withUnsafeMutablePointer(to: &info) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return result == KERN_SUCCESS ? info.phys_footprint : nil
    }

    /// Memory the system still lets this app allocate before it is terminated (iOS 13+).
    static func available() -> UInt64 {
        UInt64(os_proc_available_memory())
    }

    static func format(_ bytes: UInt64?) -> String {
        guard let bytes else { return "–" }
        return ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .memory)
    }
}

/// Samples the footprint every 20 ms on a background queue and keeps the maximum.
final class FootprintSampler {
    private let queue = DispatchQueue(label: "voice-bench.footprint", qos: .utility)
    private let lock = NSLock()
    private var timer: DispatchSourceTimer?
    private var maximum: UInt64 = 0

    func start() {
        lock.lock()
        maximum = MemoryProbe.footprint() ?? 0
        lock.unlock()
        let source = DispatchSource.makeTimerSource(queue: queue)
        source.schedule(deadline: .now(), repeating: .milliseconds(20))
        source.setEventHandler { [weak self] in self?.sample() }
        timer = source
        source.resume()
    }

    /// Stops sampling and returns the peak footprint seen since `start()`.
    func stop() -> UInt64 {
        timer?.cancel()
        timer = nil
        sample()
        lock.lock()
        defer { lock.unlock() }
        return maximum
    }

    private func sample() {
        guard let value = MemoryProbe.footprint() else { return }
        lock.lock()
        if value > maximum { maximum = value }
        lock.unlock()
    }
}
