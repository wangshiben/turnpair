// 使用单调时钟采样累计计数，轮询时保留计数值。
export class TrafficMeter {
  toBrowserBytes = 0;
  fromBrowserBytes = 0;
  constructor(clock = () => performance.now()) {
    this.clock = clock;
    this.previous = { at: clock(), toBrowserBytes: 0, fromBrowserBytes: 0 };
  }
  sample(scope) {
    const at = this.clock(), elapsed = at - this.previous.at;
    const result = {
      scope, toBrowserBytes: this.toBrowserBytes, fromBrowserBytes: this.fromBrowserBytes,
      toBrowserBytesPerSecond: elapsed > 0 ? (this.toBrowserBytes - this.previous.toBrowserBytes) * 1000 / elapsed : null,
      fromBrowserBytesPerSecond: elapsed > 0 ? (this.fromBrowserBytes - this.previous.fromBrowserBytes) * 1000 / elapsed : null,
      sampleIntervalMs: elapsed,
    };
    if (elapsed > 0) this.previous = { at, toBrowserBytes: this.toBrowserBytes, fromBrowserBytes: this.fromBrowserBytes };
    return result;
  }
}

export class ResourceSampler {
  constructor({ clock = () => performance.now(), cpuUsage = () => process.cpuUsage(), memoryUsage = () => process.memoryUsage() } = {}) {
    this.clock = clock; this.cpuUsage = cpuUsage; this.memoryUsage = memoryUsage;
    this.previous = { at: clock(), cpu: cpuUsage() };
  }
  sample() {
    const at = this.clock(), cpu = this.cpuUsage(), elapsed = at - this.previous.at;
    const cpuMicros = cpu.user + cpu.system - this.previous.cpu.user - this.previous.cpu.system;
    const result = {
      scope: 'gateway-process-only', sampledAt: new Date().toISOString(), sampleIntervalMs: elapsed,
      cpuPercentOfOneCore: elapsed > 0 ? Math.max(0, cpuMicros / (elapsed * 10)) : null,
      memory: this.memoryUsage(), cpuMicroseconds: cpu,
    };
    if (elapsed > 0) this.previous = { at, cpu };
    return result;
  }
}
