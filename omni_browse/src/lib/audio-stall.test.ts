import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyStall,
  describeStall,
  pickInboundAudioStats,
  RENDER_RECOVERY_MAX,
  shouldRecoverPlayback,
  type InboundAudioStats,
  type PlaybackSample,
} from './audio-stall.ts';

const stats = (over: Partial<InboundAudioStats> = {}): InboundAudioStats => ({
  bytesReceived: 1000, packetsReceived: 50, packetsLost: 0, jitter: 0.01, jitterBufferDelay: 1,
  concealedSamples: 0, totalSamplesReceived: 48000, audioLevel: 0.2, ...over,
});

// One sample per second, like the watcher takes.
const timeline = (rows: Array<Partial<PlaybackSample> & { stats?: InboundAudioStats | null }>): PlaybackSample[] =>
  rows.map((r, i) => ({ atMs: i * 1000, currentTime: 4 + i, paused: false, ended: false, trackLive: true, stats: stats(), ...r }));

test('healthy: the clock advances in real time', () => {
  const w = timeline([{}, {}, {}]);
  assert.equal(classifyStall(w), 'healthy');
});

test('a single sample is never called a stall', () => {
  assert.equal(classifyStall(timeline([{}])), 'healthy');
  assert.equal(classifyStall([]), 'healthy');
});

test('transport stall: playback stopped and no bytes are arriving', () => {
  const w = timeline([
    { currentTime: 6, stats: stats({ bytesReceived: 5000 }) },
    { currentTime: 6, stats: stats({ bytesReceived: 5000 }) },
    { currentTime: 6, stats: stats({ bytesReceived: 5000 }) },
  ]);
  assert.equal(classifyStall(w), 'transport');
});

test('render stall: bytes keep arriving but the element is not advancing', () => {
  const w = timeline([
    { currentTime: 6, stats: stats({ bytesReceived: 5000 }) },
    { currentTime: 6, stats: stats({ bytesReceived: 6600 }) },
    { currentTime: 6, stats: stats({ bytesReceived: 8200 }) },
  ]);
  assert.equal(classifyStall(w), 'render');
});

test('render stall: the element was paused while bytes arrive, even though currentTime crept forward', () => {
  const w = timeline([
    { currentTime: 6, stats: stats({ bytesReceived: 5000 }) },
    { currentTime: 6.01, paused: true, stats: stats({ bytesReceived: 6600 }) },
    { currentTime: 6.01, paused: true, stats: stats({ bytesReceived: 8200 }) },
  ]);
  assert.equal(classifyStall(w), 'render');
});

test('no stats: a stall is reported as unknown, not guessed', () => {
  const w = timeline([{ currentTime: 6, stats: null }, { currentTime: 6, stats: null }, { currentTime: 6, stats: null }]);
  assert.equal(classifyStall(w), 'unknown');
});

test('an ended track is a transport problem whatever the stats say', () => {
  const w = timeline([{ currentTime: 6 }, { currentTime: 6 }, { currentTime: 6, trackLive: false }]);
  assert.equal(classifyStall(w), 'transport');
});

test('recovery is attempted for render and unknown only, at most twice per utterance', () => {
  assert.equal(shouldRecoverPlayback('render', 0), true);
  assert.equal(shouldRecoverPlayback('render', RENDER_RECOVERY_MAX - 1), true);
  assert.equal(shouldRecoverPlayback('render', RENDER_RECOVERY_MAX), false);
  assert.equal(shouldRecoverPlayback('unknown', 0), true);
  assert.equal(shouldRecoverPlayback('transport', 0), false);
  assert.equal(shouldRecoverPlayback('healthy', 0), false);
});

test('describeStall reports counter deltas and tolerates missing stats', () => {
  const w = timeline([
    { currentTime: 6, stats: stats({ bytesReceived: 5000, packetsLost: 1, concealedSamples: 0 }) },
    { currentTime: 6 },
    { currentTime: 6, stats: stats({ bytesReceived: 8200, packetsLost: 4, concealedSamples: 960 }) },
  ]);
  const d = describeStall('render', w);
  assert.equal(d.bytesDelta, 3200);
  assert.equal(d.packetsLostDelta, 3);
  assert.equal(d.concealedSamplesDelta, 960);
  assert.equal(d.windowMs, 2000);
  assert.equal(describeStall('unknown', timeline([{ stats: null }, { stats: null }])).bytesDelta, null);
});

test('pickInboundAudioStats finds the audio RTP report and ignores video and non-numbers', () => {
  const picked = pickInboundAudioStats([
    { type: 'inbound-rtp', kind: 'video', bytesReceived: 99999 },
    { type: 'outbound-rtp', kind: 'audio', bytesReceived: 5 },
    { type: 'inbound-rtp', kind: 'audio', bytesReceived: 1234, packetsReceived: 12, jitter: 0.02, audioLevel: 0.5, concealedSamples: 'x' },
  ]);
  assert.equal(picked?.bytesReceived, 1234);
  assert.equal(picked?.concealedSamples, 0);
  assert.equal(picked?.audioLevel, 0.5);
  assert.equal(pickInboundAudioStats([{ type: 'codec' }]), null);
  assert.equal(pickInboundAudioStats([]), null);
});
