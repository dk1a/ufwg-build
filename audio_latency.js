"use strict";
const LATENCY_HINT_SECONDS = 0.1;
(function installAudioLatencyHint() {
    var _a;
    const host = window;
    const found = host.AudioContext || host.webkitAudioContext;
    if (found == null) {
        return;
    }
    const Original = found;
    const useHint = !((_a = document.currentScript) === null || _a === void 0 ? void 0 : _a.hasAttribute("data-no-latency-hint"));
    function Wrapped() {
        const raw = arguments[0];
        const opts = raw != null && typeof raw === "object"
            ? Object.assign({}, raw)
            : {};
        if (useHint && opts.latencyHint == null) {
            opts.latencyHint = LATENCY_HINT_SECONDS;
        }
        const context = new Original(opts);
        if (!host.BackgroundMusicAudio) {
            const bus = context.createGain();
            bus.connect(context.destination);
            host.BackgroundMusicAudio = {
                create: notify => new MusicPlayer(context, bus, notify),
                setVolume: gain => bus.gain.setTargetAtTime(gain, context.currentTime, 0.005),
            };
        }
        return context;
    }
    Wrapped.prototype = Original.prototype;
    const wrapped = Wrapped;
    host.AudioContext = wrapped;
    if (host.webkitAudioContext != null) {
        host.webkitAudioContext = wrapped;
    }
})();
function onGesture(signal, handler) {
    const events = ["pointerup", "click", "keydown"];
    const retry = () => {
        for (const event of events)
            window.removeEventListener(event, retry);
        if (!signal.aborted)
            handler();
    };
    for (const event of events)
        window.addEventListener(event, retry, { signal });
}
function later(signal, delay, handler) {
    const timer = window.setTimeout(() => {
        if (!signal.aborted)
            handler();
    }, Math.ceil(delay * 1000));
    signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
}
function stopClock(clock) {
    if (!clock)
        return;
    clock.onended = null;
    clock.stop();
}
const PRELOAD_WINDOW = 12;
const PREROLL = 0.8;
const MAX_PREROLL = 1;
const OPENING_BUFFER = 2;
class PlaybackTimeline {
    constructor() {
        this.delay = 0;
        this.end = Infinity;
        this.points = [];
    }
    renderedAt(at) {
        var _a;
        return Math.min(at, (_a = this.deadline) !== null && _a !== void 0 ? _a : Infinity) - this.delay;
    }
    observe(at, position, moving) {
        var _a, _b;
        const target = this.renderedAt(at);
        while (this.points.length && ((_b = (_a = this.points[1]) === null || _a === void 0 ? void 0 : _a.at) !== null && _b !== void 0 ? _b : at) <= target)
            this.points.shift();
        this.points.push({ at, position, moving });
    }
    position(at, media) {
        const target = this.renderedAt(at);
        if (target >= at)
            return media;
        let upper = media;
        for (let i = this.points.length - 1; i >= 0; --i) {
            const p = this.points[i];
            if (p.at <= target) {
                return Math.min(upper, p.position + (p.moving ? target - p.at : 0));
            }
            upper = Math.min(upper, p.position);
        }
        return upper;
    }
}
class MusicTrack {
    projectEnd() {
        const { duration, currentTime } = this.audio;
        const tail = this.context.currentTime + this.timeline.delay;
        if (this.state === "ended")
            return Math.min(tail, this.timeline.end);
        if (this.state !== "playing" || !Number.isFinite(duration))
            return Infinity;
        const remaining = duration - currentTime;
        if (remaining <= PREROLL && this.timeline.end <= tail)
            return this.timeline.end;
        this.timeline.end = tail + Math.max(0, remaining);
        return this.timeline.end;
    }
    prime(seconds) {
        const node = this.delayNode = this.context.createDelay(MAX_PREROLL);
        node.delayTime.value = this.timeline.delay = seconds;
        this.source.disconnect();
        this.source.connect(node);
        node.connect(this.fade);
        this.start(0);
    }
    observe() {
        this.timeline.observe(this.context.currentTime, this.audio.currentTime, this.state === "playing");
    }
    get playedPosition() {
        return this.wasAudible ? this.timeline.position(this.context.currentTime, this.audio.currentTime) : undefined;
    }
    constructor(context, bus, changed, updatePlan, reconcileDeadlines) {
        this.context = context;
        this.changed = changed;
        this.updatePlan = updatePlan;
        this.reconcileDeadlines = reconcileDeadlines;
        this.audio = new Audio();
        this.state = "idle";
        this.path = "";
        this.position = 0;
        this.request = new AbortController();
        this.required = 0;
        this.timeline = new PlaybackTimeline();
        this.wasAudible = false;
        this.permission = "unknown";
        this.attemptedPlay = false;
        this.source = context.createMediaElementSource(this.audio);
        this.fade = context.createGain();
        this.gain = this.fade.gain;
        this.gain.value = 0;
        this.source.connect(this.fade);
        this.fade.connect(bus);
    }
    live(signal, event) {
        if (signal.aborted)
            return false;
        this.reconcileDeadlines(event);
        return !signal.aborted;
    }
    prepare(path, position) {
        if (this.path === path && this.position === position)
            return;
        this.stop();
        this.path = path;
        this.position = position;
        this.state = "loading";
        this.request = new AbortController();
        const { signal } = this.request;
        const audio = this.audio;
        const listen = (name, handler) => {
            const playback = ["playing", "waiting", "ended", "error"].includes(name);
            audio.addEventListener(name, () => {
                if (this.live(signal, playback ? undefined : "observation"))
                    handler();
            }, { signal });
        };
        const progress = () => {
            if (this.state !== "loading" && this.state !== "ready")
                return;
            if (this.required > 0 && this.hasBuffer())
                this.play();
            else if (audio.readyState >= 3) {
                this.state = "ready";
                if (!this.required)
                    this.updatePlan();
            }
        };
        for (const name of ["canplay", "progress", "seeked"]) {
            listen(name, progress);
        }
        listen("timeupdate", () => {
            if (this.state === "playing")
                this.updatePlan();
        });
        listen("suspend", () => {
            if (this.required && (this.state === "loading" || this.state === "ready"))
                this.unlockDownload();
        });
        listen("error", () => this.fail(audio.error));
        listen("durationchange", () => {
            if (Number.isFinite(audio.duration))
                this.changed(this, audio.duration);
        });
        listen("ended", () => {
            this.clearWatchdog();
            this.state = "ended";
            this.observe();
            this.changed(this);
        });
        listen("waiting", () => {
            if (this.state !== "playing")
                return;
            this.state = "buffering";
            this.timeline.end = Infinity;
            this.observe();
            this.watch();
            this.changed(this);
        });
        listen("playing", () => {
            if (this.state !== "starting" && this.state !== "buffering")
                return;
            this.permission = "allowed";
            if (this.required > 0 && !this.hasBuffer()) {
                this.state = "loading";
                audio.pause();
                audio.currentTime = this.position;
                return;
            }
            this.required = 0;
            this.clearWatchdog();
            this.state = "playing";
            this.observe();
            this.changed(this);
        });
        audio.preload = "auto";
        audio.src = audio.canPlayType('audio/ogg; codecs="vorbis"') ? path : path.replace(/\.ogg$/, ".m4a");
        if (position > 0)
            audio.currentTime = position;
    }
    hasBuffer(seconds = this.required) {
        const { buffered, currentTime, seeking } = this.audio;
        if (seeking)
            return false;
        for (let i = 0; i < buffered.length; i++) {
            if (buffered.start(i) <= currentTime && buffered.end(i) - currentTime >= seconds)
                return true;
        }
        return false;
    }
    afterEvent(handler) {
        const { signal } = this.request;
        queueMicrotask(() => { if (this.live(signal))
            handler(); });
    }
    start(seconds, gesture = false) {
        if (this.state === "failed") {
            this.afterEvent(() => this.changed(this));
            return;
        }
        this.required = seconds > 0 ? seconds + 0.5 : 0;
        this.watch();
        if (!this.required || this.hasBuffer() || gesture || this.audio.readyState < 2)
            this.play();
        else
            this.unlockDownload();
    }
    unlockDownload() {
        if (this.audio.networkState === 1 && !this.attemptedPlay)
            this.play();
    }
    play() {
        this.attemptedPlay = true;
        const { signal } = this.request;
        this.state = "starting";
        this.watch();
        this.audio.play().catch((error) => {
            if (!this.live(signal) || this.state !== "starting")
                return;
            if (error.name !== "NotAllowedError")
                return this.fail(error);
            this.clearWatchdog();
            this.permission = "blocked";
            this.state = "blocked";
            this.changed(this);
            if (!signal.aborted)
                onGesture(signal, () => { if (this.live(signal))
                    this.play(); });
        });
    }
    clearWatchdog() {
        window.clearTimeout(this.watchdog);
        this.watchdog = undefined;
    }
    watch() {
        if (this.watchdog !== undefined)
            return;
        const { signal } = this.request;
        this.watchdog = window.setTimeout(() => {
            if (this.live(signal))
                this.fail("Playback timed out");
        }, 15000);
    }
    fail(error) {
        console.error("Music playback failed", this.path, error);
        this.clearWatchdog();
        this.state = "failed";
        this.changed(this);
    }
    stop() {
        this.request.abort();
        this.clearWatchdog();
        this.gain.cancelScheduledValues(0);
        this.gain.value = 0;
        this.state = "idle";
        this.required = 0;
        this.wasAudible = false;
        this.attemptedPlay = false;
        this.timeline = new PlaybackTimeline();
        if (this.delayNode) {
            this.delayNode.disconnect();
            this.source.disconnect();
            this.source.connect(this.fade);
            this.delayNode = undefined;
        }
        if (this.path) {
            this.path = "";
            this.audio.pause();
            this.audio.removeAttribute("src");
            this.audio.load();
        }
    }
    disconnect() {
        this.source.disconnect();
        this.fade.disconnect();
    }
}
class MusicPlayer {
    constructor(context, bus, notify) {
        this.context = context;
        this.notify = notify;
        this.fadeEnd = Infinity;
        this.retried = false;
        this.endReported = false;
        this.openingSeconds = 0;
        this.seconds = 0;
        const changed = (track, duration) => {
            if (duration !== undefined) {
                if (track !== this.active)
                    return;
                this.notify("duration", duration);
                this.prepareNext();
            }
            else if (track === this.candidate) {
                this.candidateChanged(track);
            }
            else {
                this.activeChanged(track);
            }
        };
        const update = () => this.prepareNext();
        const settle = (event) => this.reconcileDeadlines(event);
        this.active = new MusicTrack(context, bus, changed, update, settle);
        this.candidate = new MusicTrack(context, bus, changed, update, settle);
    }
    start(path, position, fade) {
        const promote = (this.active.state === "ended" || this.endReported) &&
            this.candidate.permission !== "blocked" && this.candidate.path === path &&
            this.candidate.position === position;
        this.clearPlan(promote);
        this.cancelRecovery();
        this.openingSeconds = fade;
        this.active.stop();
        if (promote) {
            [this.active, this.candidate] = [this.candidate, this.active];
            this.reportDuration();
            if (this.active.state === "playing") {
                this.active.wasAudible = true;
                return;
            }
            if (this.active.state === "starting")
                return;
        }
        else {
            this.candidate.stop();
            this.active.prepare(path, position);
        }
        this.active.start(0);
    }
    schedule(delay, gesture, path, position, successor = "", opening = 1) {
        var _a;
        (_a = this.dwell) === null || _a === void 0 ? void 0 : _a.abort();
        const due = delay < 0 || gesture ? Infinity : performance.now() / 1000 + delay;
        this.plan = { due, path, position, successor, opening };
        this.prepareNext();
        if (delay < 0)
            return;
        this.dwell = new AbortController();
        const { signal } = this.dwell;
        const wake = () => {
            this.reconcileDeadlines();
            if (signal.aborted)
                return;
            this.dwell = undefined;
            if (this.openingAudible())
                return;
            this.notify(gesture ? "gesture" : "retry");
        };
        if (gesture)
            onGesture(signal, wake);
        else
            later(signal, delay, wake);
    }
    openingAudible() {
        return !!this.rotation && this.candidate.state === "playing" &&
            this.context.currentTime >= this.rotation.opens;
    }
    reconcileDeadlines(fired) {
        var _a;
        const now = this.context.currentTime;
        if (this.clock && (this.clock === fired || now >= this.fadeEnd)) {
            this.completeFade();
            return;
        }
        if (this.endReported)
            return;
        const drained = this.drain && (this.drain.clock === fired || now >= this.drain.end);
        const rotated = fired !== "observation" && this.rotation &&
            now >= this.rotation.end && this.openingAudible();
        if (!drained && !rotated)
            return;
        stopClock((_a = this.drain) === null || _a === void 0 ? void 0 : _a.clock);
        this.drain = undefined;
        this.recovery = "advance";
        if (this.isPreparing())
            this.rejectCandidate(false);
        else
            this.resumeRecovery();
    }
    prepareNext(wake = false) {
        var _a, _b;
        const now = this.context.currentTime;
        const end = (_b = (_a = this.drain) === null || _a === void 0 ? void 0 : _a.end) !== null && _b !== void 0 ? _b : this.active.projectEnd();
        if (!this.plan || this.transition || this.openingAudible())
            return;
        const { due, path, position, successor } = this.plan;
        const left = Math.max(0, end - now);
        const rotating = this.active.state === "playing" || this.drain !== undefined;
        const natural = rotating && successor && this.candidate.permission !== "blocked" &&
            left <= PRELOAD_WINDOW && left < due - performance.now() / 1000;
        if (!natural || this.candidate.path !== successor)
            this.cancelLaunch();
        if (!natural) {
            if (path)
                this.candidate.prepare(path, position);
            else if (this.candidate.path)
                this.candidate.stop();
            return;
        }
        this.candidate.prepare(successor, 0);
        if (this.rotation || this.launch)
            return;
        if (left > (wake ? MAX_PREROLL : PREROLL)) {
            const clock = this.launch = this.context.createConstantSource();
            clock.onended = () => {
                this.reconcileDeadlines();
                if (this.launch !== clock)
                    return;
                this.launch = undefined;
                this.prepareNext(true);
            };
            clock.start();
            clock.stop(now + left - PREROLL);
            return;
        }
        const tail = Math.max(0, left - this.active.timeline.delay - 0.05);
        if (left > 0 && this.candidate.state === "ready" && this.candidate.hasBuffer(OPENING_BUFFER) &&
            (this.drain || this.active.hasBuffer(tail))) {
            const lead = Math.min((this.context.baseLatency || 0) / 2, 0.1, left / 2);
            const delay = left - lead;
            this.rotation = { opens: now + delay, end };
            this.candidate.prime(delay);
        }
    }
    cancelLaunch() {
        stopClock(this.launch);
        this.launch = undefined;
        if (this.rotation) {
            this.rotation = undefined;
            this.candidate.stop();
        }
    }
    clearPlan(promoting = false) {
        var _a;
        (_a = this.dwell) === null || _a === void 0 ? void 0 : _a.abort();
        this.dwell = undefined;
        this.plan = undefined;
        if (promoting)
            this.rotation = undefined;
        this.cancelLaunch();
    }
    cancelDwell() {
        this.clearPlan();
        this.candidate.stop();
    }
    crossfade(path, position, seconds, gesture) {
        this.clearPlan();
        this.transition = "preparing";
        this.seconds = seconds;
        this.candidate.prepare(path, position);
        this.candidate.start(seconds, gesture);
    }
    isPreparing() {
        return this.transition === "preparing";
    }
    cancelPreparation() {
        if (!this.isPreparing())
            return;
        this.candidate.stop();
        this.transition = undefined;
        if (this.recovery)
            queueMicrotask(() => {
                this.reconcileDeadlines();
                this.resumeRecovery();
            });
    }
    fadeOut(seconds) {
        this.cancelDwell();
        this.transition = "silence";
        const now = this.context.currentTime;
        this.ramp(this.active, false, now, seconds);
        this.finishFade(now, seconds);
    }
    candidateChanged(track) {
        if (this.rotation && this.plan) {
            if (track.state === "playing") {
                this.ramp(track, true, Math.max(this.context.currentTime, this.rotation.opens), this.plan.opening);
            }
            else {
                this.cancelLaunch();
            }
            return;
        }
        if (!this.transition || this.transition === "silence")
            return;
        if (["failed", "blocked", "ended", "buffering"].includes(track.state)) {
            this.rejectCandidate(track.state === "blocked");
        }
        else if (track.state === "playing" && this.transition === "preparing") {
            this.transition = "fading";
            const now = this.context.currentTime;
            this.ramp(track, true, now, this.seconds);
            this.ramp(this.active, false, now, this.seconds);
            this.finishFade(now, this.seconds);
        }
    }
    activeChanged(track) {
        var _a, _b, _c;
        if (track.state === "blocked" && !this.transition && this.candidate.permission === "allowed") {
            const { path, position } = track;
            track.stop();
            [this.active, this.candidate] = [this.candidate, track];
            this.active.prepare(path, position);
            this.active.start(0);
        }
        else if (track.state === "failed") {
            this.cancelLaunch();
            const restart = { path: track.path, position: track.wasAudible ? 0 : track.position };
            this.interruptedPosition = (_a = track.playedPosition) !== null && _a !== void 0 ? _a : this.interruptedPosition;
            track.stop();
            this.retry = new AbortController();
            const { signal } = this.retry;
            later(signal, 15, () => {
                this.reconcileDeadlines();
                if (signal.aborted)
                    return;
                this.recovery = this.retried ? "advance" : restart;
                this.resumeRecovery();
            });
        }
        else if (track.state === "ended") {
            const now = this.context.currentTime;
            const end = (_c = (_b = this.rotation) === null || _b === void 0 ? void 0 : _b.end) !== null && _c !== void 0 ? _c : track.projectEnd();
            if (end <= now) {
                this.recovery = "advance";
                if (this.isPreparing()) {
                    this.candidate.afterEvent(() => {
                        if (this.recovery === "advance" && this.isPreparing())
                            this.rejectCandidate(false);
                    });
                }
                this.resumeRecovery();
                return;
            }
            const clock = this.context.createConstantSource();
            this.drain = { clock, end };
            if (this.launch)
                this.cancelLaunch();
            this.prepareNext(true);
            clock.onended = () => this.reconcileDeadlines(clock);
            clock.start();
            clock.stop(end);
        }
        else {
            if (track.state === "playing" && !track.wasAudible && !this.clock) {
                this.ramp(track, true, this.context.currentTime, this.openingSeconds);
            }
            this.prepareNext();
        }
    }
    rejectCandidate(blocked) {
        if (this.transition === "fading") {
            this.cancelClock();
            this.active.timeline.deadline = undefined;
            this.active.gain.cancelScheduledValues(0);
            if (this.active.wasAudible || this.active.state === "playing") {
                this.active.gain.setTargetAtTime(1, this.context.currentTime, 0.01);
                this.active.wasAudible = true;
            }
        }
        this.candidate.stop();
        this.transition = undefined;
        this.notify(blocked ? "blocked" : "error");
        this.resumeRecovery();
    }
    resumeRecovery() {
        if (this.transition || !this.recovery)
            return;
        const action = this.recovery;
        this.recovery = undefined;
        if (action === "advance") {
            if (this.endReported)
                return;
            this.endReported = true;
            this.notify("ended");
        }
        else {
            this.retried = true;
            this.openingSeconds = 1;
            this.active.prepare(action.path, action.position);
            this.active.start(0);
        }
    }
    cancelRecovery() {
        var _a, _b;
        stopClock((_a = this.drain) === null || _a === void 0 ? void 0 : _a.clock);
        this.drain = undefined;
        (_b = this.retry) === null || _b === void 0 ? void 0 : _b.abort();
        this.retry = undefined;
        this.interruptedPosition = undefined;
        this.recovery = undefined;
        this.retried = false;
        this.endReported = false;
    }
    ramp(track, incoming, now, seconds) {
        if (incoming && (track === this.active || this.transition === "fading"))
            track.wasAudible = true;
        const { gain } = track;
        const start = gain.value;
        gain.cancelScheduledValues(0);
        if (seconds <= 0) {
            gain.value = incoming ? 1 : 0;
            return;
        }
        const curve = new Float32Array(129);
        for (let i = 0; i < curve.length; i++) {
            const angle = i * Math.PI / (2 * (curve.length - 1));
            curve[i] = incoming ? Math.sin(angle) : start * Math.cos(angle);
        }
        gain.setValueCurveAtTime(curve, now, seconds);
    }
    finishFade(now, seconds) {
        this.active.observe();
        this.fadeEnd = now + seconds;
        this.active.timeline.deadline = this.fadeEnd;
        const clock = this.clock = this.context.createConstantSource();
        clock.onended = () => this.reconcileDeadlines(clock);
        clock.start();
        clock.stop(this.fadeEnd);
    }
    completeFade() {
        var _a, _b;
        this.cancelClock();
        const position = (_b = (_a = this.active.playedPosition) !== null && _a !== void 0 ? _a : this.interruptedPosition) !== null && _b !== void 0 ? _b : -1;
        this.cancelRecovery();
        this.active.stop();
        if (this.transition === "fading") {
            [this.active, this.candidate] = [this.candidate, this.active];
        }
        this.transition = undefined;
        this.notify("handoff", position);
        this.reportDuration();
    }
    reportDuration() {
        const { path, audio } = this.active;
        if (path && Number.isFinite(audio.duration))
            this.notify("duration", audio.duration);
    }
    cancelClock() {
        stopClock(this.clock);
        this.clock = undefined;
    }
    stop() {
        this.reconcileDeadlines();
        this.cancelClock();
        this.cancelDwell();
        this.cancelRecovery();
        this.transition = undefined;
        this.active.stop();
    }
    dispose() {
        this.stop();
        this.active.disconnect();
        this.candidate.disconnect();
    }
}
