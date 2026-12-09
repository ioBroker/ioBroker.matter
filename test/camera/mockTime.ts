import { type Duration, Lifetime, Time, type Timer, Timestamp } from '@matter/main';

/** A timer of {@link MockMatterTime}: it fires only when the test moves the clock past it. */
class MockTimer implements Timer {
    utility = false;
    readonly systemId = undefined;
    isRunning = false;
    readonly #time: MockMatterTime;
    readonly #callback: Timer.Callback;

    constructor(
        time: MockMatterTime,
        public name: string,
        public interval: Duration,
        callback: Timer.Callback,
        public readonly isPeriodic: boolean,
    ) {
        this.#time = time;
        this.#callback = callback;
    }

    start(): this {
        this.stop();
        this.isRunning = true;
        Time.register(this);
        this.#time.schedule(this, this.#time.nowMs + this.interval);
        return this;
    }

    stop(): this {
        if (this.isRunning) {
            this.isRunning = false;
            Time.unregister(this);
        }
        this.#time.unschedule(this);
        return this;
    }

    fire(): void {
        if (this.isPeriodic) {
            this.#time.schedule(this, this.#time.nowMs + this.interval);
        } else {
            this.isRunning = false;
            Time.unregister(this);
        }
        using lifetime = Lifetime(this.name);
        this.#callback(lifetime);
    }
}

const START_MS = 1_750_000_000_000;

/**
 * The part of matter.js' `MockTime` (from `@matter/testing`, which the adapter does not install) that the ported
 * camera tests use. While enabled it is `Time.default`: matter.js time and timers follow it, and the clock moves
 * only on {@link advance}. Node's own `setTimeout` and `setImmediate` keep running, as with matter.js' MockTime.
 */
class MockMatterTime extends Time {
    #nowMs = START_MS;
    #real?: Time;
    readonly #due = new Map<MockTimer, number>();

    override get now(): Date {
        return new Date(this.#nowMs);
    }

    override get nowMs(): Timestamp {
        return Timestamp(this.#nowMs);
    }

    override get nowUs(): Timestamp {
        return Timestamp(this.#nowMs);
    }

    override get macrotask(): Promise<void> {
        return new Promise(resolve => setImmediate(resolve));
    }

    override getTimer(name: string, duration: Duration, callback: Timer.Callback): Timer {
        return new MockTimer(this, name, duration, callback, false);
    }

    override getPeriodicTimer(name: string, duration: Duration, callback: Timer.Callback): Timer {
        return new MockTimer(this, name, duration, callback, true);
    }

    schedule(timer: MockTimer, atMs: number): void {
        this.#due.set(timer, atMs);
    }

    unschedule(timer: MockTimer): void {
        this.#due.delete(timer);
    }

    enable(): void {
        if (this.#real === undefined) {
            this.#real = Time.default;
            Time.default = this;
        }
    }

    disable(): void {
        if (this.#real !== undefined) {
            Time.default = this.#real;
            this.#real = undefined;
        }
        this.#due.clear();
    }

    /** Starts over at the fixed start time, without timers, and enables the mock. */
    reset(): void {
        this.disable();
        this.#nowMs = START_MS;
        this.enable();
    }

    /** Moves the clock on, firing each timer that falls due at its time and letting the work it starts run. */
    async advance(ms: number): Promise<void> {
        const targetMs = this.#nowMs + ms;
        for (;;) {
            let next: [MockTimer, number] | undefined;
            for (const entry of this.#due) {
                if (entry[1] <= targetMs && (next === undefined || entry[1] < next[1])) {
                    next = entry;
                }
            }
            if (next === undefined) {
                break;
            }
            const [timer, atMs] = next;
            this.#due.delete(timer);
            this.#nowMs = Math.max(this.#nowMs, atMs);
            timer.fire();
            await this.macrotask;
        }
        this.#nowMs = targetMs;
        await this.macrotask;
    }
}

export const MockTime = new MockMatterTime();
