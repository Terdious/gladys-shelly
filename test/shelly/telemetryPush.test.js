import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import { normalizeConfig } from '../../src/config.js';
import { createShellyClient } from '../../src/shelly/client.js';
import { createTelemetry } from '../../src/shelly/telemetry.js';
import { PRO_3EM_STATUS, PRO_4PM_STATUS, startFakeShelly } from '../helpers/fakeShelly.js';

/** Poll until `predicate()` is truthy (or fail after `timeout` ms). */
async function waitFor(predicate, { timeout = 4000, interval = 10 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = predicate();
    if (value) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error('waitFor: condition not met in time');
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

describe('telemetry with the real-time push channel', () => {
  const devices = [];
  const engines = [];
  after(async () => {
    engines.forEach((engine) => engine.stop());
    await Promise.all(devices.map((device) => device.close()));
  });

  /**
   * Build a telemetry engine wired to a real fake device, with a fake Gladys
   * recording everything published.
   */
  function engineFor(device, rawConfig = {}, { now } = {}) {
    const config = normalizeConfig(rawConfig);
    const published = [];
    const sceneEvents = [];
    const httpPolls = () => device.calls.filter((c) => c.method === 'Shelly.GetStatus').length;

    const gladysDevice = {
      external_id: `ext:shelly:device:${device.info.id}`,
      params: [
        { name: 'SHELLY_ID', value: device.info.id },
        { name: 'IP_ADDRESS', value: device.host },
      ],
    };

    const gladys = {
      devices: [gladysDevice],
      async getDevices() {
        return [gladysDevice];
      },
      // Recorded in the same timeline as the states, so a test can check
      // which one Gladys received first.
      async publishCameraImage(deviceExternalId, image) {
        published.push({ camera_image: deviceExternalId, image });
      },
      async publishStates(states) {
        published.push(...states);
      },
      async publishState(externalId, state) {
        published.push({ device_feature_external_id: externalId, state });
      },
      async publishSceneEvent(key, data) {
        sceneEvents.push([key, data]);
      },
      async publishTransports() {},
      externalIds(type, platformId) {
        return {
          device: `ext:shelly:${type}:${platformId}`,
          feature: (key) => `ext:shelly:${type}:${platformId}:${key}`,
        };
      },
    };

    const client = createShellyClient({
      getConfig: () => config,
      cloud: {
        async getStatus() {
          throw new Error('cloud not configured');
        },
      },
    });

    const telemetry = createTelemetry({
      gladys,
      client,
      getConfig: () => config,
      ...(now ? { now } : {}),
    });
    engines.push(telemetry);
    return { telemetry, published, sceneEvents, httpPolls, gladysDevice };
  }

  const featureId = (device, key) => `ext:shelly:device:${device.info.id}:${key}`;

  it('publishes a pushed relay change within a second, without waiting for a cycle', async () => {
    const device = await startFakeShelly({
      info: { id: 'shellypro4pm-ece334ea4d10', mac: 'ECE334EA4D10', gen: 2 },
      status: structuredClone(PRO_4PM_STATUS),
    });
    devices.push(device);
    // 1 s real-time cadence so the test does not wait for the 5 s default.
    const { telemetry, published } = engineFor(device, { realtime_interval: '1' });

    // One cycle opens the real-time connection for the created device.
    await telemetry.refreshValues();
    await waitFor(() => telemetry.wsHub.isLive('shellypro4pm-ece334ea4d10'));
    published.length = 0;

    // Someone flips the relay on the wall.
    device.push({ 'switch:1': { id: 1, output: true } });

    const state = await waitFor(() =>
      published.find((s) => s.device_feature_external_id === featureId(device, 'switch:1:binary')),
    );
    // This is the whole point of #2: 30 s of latency becomes ~1 s.
    assert.equal(state.state, 1);
  });

  it('publishes a short camera motion pulse that the real-time window would swallow', async () => {
    // Recorded on a real S1CM: motion true, then false 3 s later, well inside
    // the default 5 s real-time window.
    const device = await startFakeShelly({
      info: { id: 'shellycamera-6ca613788571', mac: '6CA613788571', gen: 3 },
      status: {
        'camera:0': { id: 0, arm: true, privacy: false, motion: false, streams: 1 },
        sys: {},
      },
    });
    devices.push(device);
    const { telemetry, published } = engineFor(device);

    await telemetry.refreshValues();
    await waitFor(() => telemetry.wsHub.isLive('shellycamera-6ca613788571'));
    published.length = 0;

    const motionId = featureId(device, 'camera:0:motion');
    device.push({ 'camera:0': { motion: true }, 'camerazone:200': { motion: true } });
    await waitFor(() => published.some((s) => s.device_feature_external_id === motionId));
    device.push({ 'camera:0': { motion: false }, 'camerazone:200': { motion: false } });
    await waitFor(
      () => published.filter((s) => s.device_feature_external_id === motionId).length === 2,
      { timeout: 2000 },
    );

    // Both edges, in order, long before the 5 s window would have flushed.
    assert.deepEqual(
      published.filter((s) => s.device_feature_external_id === motionId).map((s) => s.state),
      [1, 0],
    );
  });

  describe('camera thumbnails', () => {
    // From a real S1CM: the recording is only listed once the clip is done,
    // and its thumbnail only exists as its `thumbnail_url`.
    const RECORDING = {
      media_id: '01a23c3b-018b-7267-bcc7-5220dd35ca2b',
      type: 'video',
      ts: 1796306829.707,
      duration: 20,
      trigger: { component: 'camerazone:200', event: 'motion_detected', ts: 1796306829 },
      url: '/storage/01a23c3b-018b-7267-bcc7-5220dd35ca2b/b930/MOV_20261203_140709707.mp4',
      thumbnail_url:
        '/storage/01a23c3b-018b-7267-bcc7-5220dd35ca2b/1098/IMG_20261203_140709707.jpg',
    };
    const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 8, 7, 0xff, 0xd9]);
    const IMAGE = `image/jpg;base64,${JPEG.toString('base64')}`;
    const mediaReady = (mediaId, mimeType) => ({
      events: [
        {
          component: 'camera:0',
          event: 'media_ready',
          rec_id: '01a23c3b-018b-71cf-9aa4-6d0ab62d800e',
          media_id: mediaId,
          mime_type: mimeType,
          ts: RECORDING.ts,
        },
      ],
    });

    /** A camera holding one finished recording, behind a password. */
    async function startCamera() {
      const device = await startFakeShelly({
        info: { id: 'shellycamera-6ca613788571', mac: '6CA613788571', gen: 3 },
        password: 'secret',
        status: {
          'camera:0': { id: 0, arm: true, privacy: false, motion: false, streams: 1 },
          sys: {},
        },
        storageItems: [RECORDING],
        files: { [RECORDING.thumbnail_url]: JPEG },
      });
      devices.push(device);
      return device;
    }

    it('publishes the motion at once, and the recording thumbnail when the clip is ready', async () => {
      const device = await startCamera();
      const { telemetry, published, gladysDevice } = engineFor(device, {
        device_password: 'secret',
      });
      await telemetry.refreshValues();
      await waitFor(() => telemetry.wsHub.isLive('shellycamera-6ca613788571'));
      published.length = 0;

      // The motion, with the early picture the camera never lists on its own.
      device.push(mediaReady('01a23c3b-018b-7f69-b98e-275643fb999b', 'image/jpeg'), 'NotifyEvent');
      device.push({ 'camera:0': { motion: true } });
      const motionId = featureId(device, 'camera:0:motion');
      await waitFor(() => published.some((s) => s.device_feature_external_id === motionId));
      // No lookup for a picture Storage.List will never show.
      assert.ok(!published.some((s) => s.camera_image));
      assert.deepEqual(device.fileDownloads, []);

      // ~20 s later: the clip is complete, and so is its thumbnail.
      device.push(mediaReady(RECORDING.media_id, 'video/mp4'), 'NotifyEvent');
      const sent = await waitFor(() =>
        published.find((s) => s.camera_image === gladysDevice.external_id),
      );
      assert.equal(sent.image, IMAGE);

      // The widget's live view is that thumbnail, without a second download.
      assert.equal(await telemetry.cameraImage(gladysDevice), IMAGE);
      assert.deepEqual(device.fileDownloads, [RECORDING.thumbnail_url]);
      assert.ok(!device.calls.some((call) => call.method === 'Camera.CaptureImage'));
    });

    it('serves the newest picture of the SD card before the first motion', async () => {
      const device = await startCamera();
      const { telemetry, gladysDevice } = engineFor(device, { device_password: 'secret' });

      assert.equal(await telemetry.cameraImage(gladysDevice), IMAGE);
      assert.ok(!device.calls.some((call) => call.method === 'Camera.CaptureImage'));
    });
  });

  it('turns a button pushed on the device into a button state and a scene event', async () => {
    const device = await startFakeShelly({
      info: { id: 'shellyplusi4-c4d8d5571234', mac: 'C4D8D5571234', gen: 2 },
      status: { 'input:0': { id: 0, state: null }, sys: {} },
    });
    devices.push(device);
    const { telemetry, published, sceneEvents } = engineFor(device);

    await telemetry.refreshValues();
    await waitFor(() => telemetry.wsHub.isLive('shellyplusi4-c4d8d5571234'));

    device.push(
      { events: [{ component: 'input:0', id: 0, event: 'long_push', ts: 1.5 }] },
      'NotifyEvent',
    );

    const state = await waitFor(() =>
      published.find((s) => s.device_feature_external_id === featureId(device, 'input:0:button')),
    );
    assert.equal(state.state, 6);
    await waitFor(() => sceneEvents.length === 1);
    assert.equal(sceneEvents[0][1].event, 'long_push');
  });

  it('puts control-relevant values on the real-time lane and leaves the rest behind', async () => {
    const device = await startFakeShelly({
      info: { id: 'shellypro4pm-a', mac: 'A', gen: 2 },
      status: structuredClone(PRO_4PM_STATUS),
    });
    devices.push(device);
    const { telemetry, published } = engineFor(device, { realtime_interval: '1' });

    await telemetry.refreshValues();
    await waitFor(() => telemetry.wsHub.isLive('shellypro4pm-a'));
    published.length = 0;

    // switch:1 starts off and idle in the fixture, so every value below moves.
    device.push({
      'switch:1': { id: 1, output: true, apower: 99.9, voltage: 240.5, aenergy: { total: 999 } },
    });
    await waitFor(() =>
      published.find((s) => s.device_feature_external_id === featureId(device, 'switch:1:binary')),
    );

    const sent = (key) =>
      published.some((s) => s.device_feature_external_id === featureId(device, key));

    // The relay state and its power are what a control scene reacts to.
    assert.equal(sent('switch:1:power'), true);
    // Voltage and the energy counter are not: a Pro 3EM pushes about once a
    // SECOND across ~25 measurements, and forwarding all of it would be
    // ~900 states/minute against a 300/minute cap.
    assert.equal(sent('switch:1:voltage'), false);
    assert.equal(sent('switch:1:energy'), false);
  });

  it('puts every phase of a three-phase meter on the real-time lane, not just the total', async () => {
    // The bench symptom this fixes: on the SAME Pro 3EM the total power
    // refreshed every 5 s while L1/L2/L3 waited for the 30 s cycle, so the
    // device looked fast and slow at once ("ça dépend"). A per-phase load is
    // exactly as real-time as their sum.
    const device = await startFakeShelly({
      info: { id: 'shellypro3em-phases', mac: 'F1', gen: 2 },
      status: structuredClone(PRO_3EM_STATUS),
    });
    devices.push(device);
    const { telemetry, published } = engineFor(device, { realtime_interval: '1' });

    await telemetry.refreshValues();
    await waitFor(() => telemetry.wsHub.isLive('shellypro3em-phases'));
    published.length = 0;

    device.push({
      'em:0': {
        id: 0,
        a_act_power: 111.1,
        b_act_power: 222.2,
        c_act_power: 333.3,
        total_act_power: 666.6,
        a_voltage: 231.9,
        a_current: 9.876,
        a_aprt_power: 444.4,
      },
    });
    await waitFor(() =>
      published.find(
        (s) => s.device_feature_external_id === featureId(device, 'em:0:total_active_power'),
      ),
    );

    const sent = (key) =>
      published.some((s) => s.device_feature_external_id === featureId(device, key));

    assert.equal(sent('em:0:l1_active_power'), true);
    assert.equal(sent('em:0:l2_active_power'), true);
    assert.equal(sent('em:0:l3_active_power'), true);
    // The lane stays about POWER: adding voltage, current and apparent power
    // would triple its cost for values nobody controls anything with.
    assert.equal(sent('em:0:l1_voltage'), false);
    assert.equal(sent('em:0:l1_current'), false);
    assert.equal(sent('em:0:l1_apparent_power'), false);
  });

  it('slows its own lane down rather than losing states to the rate limit', async () => {
    // The lane is sized by the FLEET, not by the configuration: the same
    // feature list is free on one meter and over budget on ten. So it measures
    // what it publishes and stretches itself — a slower lane is visible, a
    // state the host API refuses is not.
    const device = await startFakeShelly({
      info: { id: 'shellypro3em-budget', mac: 'F2', gen: 2 },
      status: structuredClone(PRO_3EM_STATUS),
    });
    devices.push(device);
    // A clock we advance by hand: the controller reasons over a rolling MINUTE,
    // and no test should take a minute to prove it.
    const clock = { at: Date.now() };
    const { telemetry, published } = engineFor(
      device,
      { realtime_interval: '1' },
      { now: () => clock.at },
    );

    await telemetry.refreshValues();
    await waitFor(() => telemetry.wsHub.isLive('shellypro3em-budget'));
    assert.equal(telemetry.effectiveRealtimeSeconds(), 1, 'an idle fleet gets what it asked for');

    // Spend far past the safe rate (240/min), spread over a virtual minute so
    // the states land in the measurement window AND the dwell elapses.
    for (let spin = 1; spin <= 45; spin += 1) {
      clock.at += 1500;
      const em = { id: 0 };
      Object.entries(device.status['em:0']).forEach(([key, value]) => {
        em[key] = key === 'id' || typeof value !== 'number' ? value : value + spin;
      });
      device.status['em:0'] = em;
      device.push({ 'em:0': em });
      // The push travels over a real socket: give it a tick to land, otherwise
      // the cycle below drains an empty buffer and the budget never fills.

      await new Promise((resolve) => setTimeout(resolve, 5));

      await telemetry.refreshValues();
    }
    assert.ok(published.length > 500, `expected a busy fleet, got ${published.length} states`);

    const slowed = telemetry.effectiveRealtimeSeconds();
    assert.ok(slowed > 1, `the lane must stretch when over budget, stayed at ${slowed}s`);

    // The bench bug: it used to snap straight back to the configured interval
    // on the first sample under the threshold, then blow past it again — 5 s,
    // 6 s, 5 s, 6 s, four times a minute. The rate must fall well under the
    // threshold before it speeds up, and then only one second at a time.
    clock.at += 61000;
    assert.equal(
      telemetry.effectiveRealtimeSeconds(),
      slowed - 1,
      'it must step back down, not snap back to the floor',
    );

    // And it holds that decision for a full window. The rate is a rolling
    // minute, so re-deciding after thirty seconds means deciding on a number
    // that still describes the previous cadence.
    clock.at += 30000;
    assert.equal(
      telemetry.effectiveRealtimeSeconds(),
      slowed - 1,
      'a decision must hold for the window it will be judged on',
    );

    // Now the case that actually flapped on the bench: a rate that sits just
    // UNDER the slow-down threshold. A single threshold reads that as "there is
    // room again", speeds up, goes straight back over, and the log fills with
    // 5 s / 6 s / 5 s / 6 s. It must hold instead.
    const held = telemetry.effectiveRealtimeSeconds();
    const inBand = 220; // between REALTIME_RELAX_RATE (200) and the 240 threshold
    for (let spin = 1; spin <= inBand; spin += 1) {
      // Spent in a burst SHORTER than the dwell, so the whole burst is still in
      // the measurement window when the controller is next allowed to decide.
      clock.at += 90;
      device.push({ 'em:0': { id: 0, a_act_power: spin } });

      await new Promise((resolve) => setTimeout(resolve, 1));

      await telemetry.flushFast();
    }
    clock.at += 41000;

    assert.equal(
      telemetry.effectiveRealtimeSeconds(),
      held,
      'a rate just under the threshold must not be read as room to speed up',
    );
  });

  it('serves a live device from its buffer instead of polling it over HTTP', async () => {
    const device = await startFakeShelly({
      info: { id: 'shellypro4pm-b', mac: 'B', gen: 2 },
      status: structuredClone(PRO_4PM_STATUS),
    });
    devices.push(device);
    const { telemetry, published, httpPolls } = engineFor(device);

    await telemetry.refreshValues();
    await waitFor(() => telemetry.wsHub.isLive('shellypro4pm-b'));
    const pollsAfterFirstCycle = httpPolls();
    published.length = 0;

    // A fresh measurement arrives over the push channel...
    device.push({ 'switch:0': { id: 0, output: true, apower: 123.4 } });
    await waitFor(() => telemetry.wsHub.isLive('shellypro4pm-b'));
    await new Promise((resolve) => setTimeout(resolve, 1200));

    // ...and the next cycle publishes it from the buffer, with no HTTP call.
    await telemetry.refreshValues();

    assert.equal(httpPolls(), pollsAfterFirstCycle);
    const power = published.find(
      (s) => s.device_feature_external_id === featureId(device, 'switch:0:power'),
    );
    assert.equal(power.state, 123.4);
  });

  it('falls back to polling a device that is not pushing', async () => {
    const device = await startFakeShelly({
      info: { id: 'shellypro4pm-c', mac: 'C', gen: 2 },
      status: structuredClone(PRO_4PM_STATUS),
    });
    devices.push(device);
    // Preferring the cloud means no WebSocket at all — the poll path must
    // still carry everything on its own.
    const { telemetry, published, httpPolls } = engineFor(device, { GLADYS_PREFER_LOCAL: true });

    await telemetry.refreshValues();
    await waitFor(() => telemetry.wsHub.isLive('shellypro4pm-c'));

    telemetry.wsHub.stop();
    published.length = 0;
    const before = httpPolls();

    // Move a value on the device so the cycle has something to report: with
    // nothing changed the dedup would (correctly) publish nothing, and the
    // assertion below would be testing the dedup rather than the fallback.
    device.status['switch:2'].apower = 55.5;

    await telemetry.refreshValues();

    assert.ok(httpPolls() > before, 'the device must be read over HTTP again');
    assert.equal(
      published.find((s) => s.device_feature_external_id === featureId(device, 'switch:2:power'))
        .state,
      55.5,
    );
  });

  it('drops the buffer of a device whose socket died, rather than publishing stale values', async () => {
    const device = await startFakeShelly({
      info: { id: 'shellypro4pm-d', mac: 'D', gen: 2 },
      status: structuredClone(PRO_4PM_STATUS),
    });
    devices.push(device);
    const { telemetry, published } = engineFor(device);

    await telemetry.refreshValues();
    await waitFor(() => telemetry.wsHub.isLive('shellypro4pm-d'));
    published.length = 0;

    device.push({ 'switch:0': { id: 0, apower: 777.7 } });
    device.dropSockets();
    await waitFor(() => !telemetry.wsHub.isLive('shellypro4pm-d'));

    // The buffered 777.7 was never confirmed by a live socket: the cycle must
    // re-read the device rather than publish a value it cannot vouch for.
    await telemetry.refreshValues();
    assert.equal(
      published.some((s) => s.state === 777.7),
      false,
    );
  });

  it('stops every real-time connection when telemetry stops', async () => {
    const device = await startFakeShelly({
      info: { id: 'shellypro4pm-e', mac: 'E', gen: 2 },
      status: structuredClone(PRO_4PM_STATUS),
    });
    devices.push(device);
    const { telemetry } = engineFor(device);

    await telemetry.refreshValues();
    await waitFor(() => device.connectedClients() === 1);

    telemetry.stop();
    await waitFor(() => device.connectedClients() === 0);
  });
});
