import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import {
  CAMERA_IMAGE_PREFIX,
  fetchThumbnail,
  findThumbnailPath,
  latestThumbnailPath,
  toCameraImage,
} from '../../src/shelly/cameraMedia.js';
import { createRpcClient } from '../../src/shelly/rpc.js';
import { startFakeShelly } from '../helpers/fakeShelly.js';

// Shapes from a real S1CM `Storage.List` (newest first).
const SNAPSHOT = {
  media_id: '01a22852-4379-71b6-8905-86ee76f6f1cd',
  type: 'image',
  ts: 1795972809.593,
  size: 83703,
  url: '/storage/01a22852-4379-71b6-8905-86ee76f6f1cd/938e/IMG_20261129_172009592.jpg',
};
const RECORDING = {
  media_id: '01a22851-6ab1-7889-bac6-13bc68bea329',
  type: 'video',
  ts: 1795972754.097,
  duration: 20,
  url: '/storage/01a22851-6ab1-7889-bac6-13bc68bea329/f330/MOV_20261129_171914096.mp4',
  thumbnail_url: '/storage/01a22851-6ab1-7889-bac6-13bc68bea329/2e91/IMG_20261129_171914096.jpg',
};

describe('camera thumbnails', () => {
  it('finds a thumbnail listed as an image of its own', () => {
    assert.equal(findThumbnailPath([RECORDING, SNAPSHOT], SNAPSHOT.media_id), SNAPSHOT.url);
  });

  it('finds a thumbnail only listed as the thumbnail of its recording', () => {
    assert.equal(
      findThumbnailPath([SNAPSHOT, RECORDING], RECORDING.media_id),
      RECORDING.thumbnail_url,
    );
    assert.equal(findThumbnailPath([SNAPSHOT], 'unknown'), undefined);
  });

  it('picks the newest picture by timestamp, whatever the listing order', () => {
    assert.equal(latestThumbnailPath([RECORDING, SNAPSHOT]), SNAPSHOT.url);
    const newerRecording = { ...RECORDING, ts: SNAPSHOT.ts + 60 };
    assert.equal(latestThumbnailPath([SNAPSHOT, newerRecording]), RECORDING.thumbnail_url);
    assert.equal(latestThumbnailPath([]), undefined);
  });

  it('refuses an image the Gladys core would refuse, counting the base64 string', () => {
    // 100 KB of JPEG is 133 KB once encoded: accepted.
    const ok = toCameraImage(Buffer.alloc(100 * 1024, 1));
    assert.ok(ok.image.startsWith(CAMERA_IMAGE_PREFIX));
    // 120 KB of JPEG is 160 KB once encoded: over the 150 KB bound.
    const tooBig = toCameraImage(Buffer.alloc(120 * 1024, 1));
    assert.equal(tooBig.image, undefined);
    assert.match(tooBig.reason, /over the Gladys image limit/);
  });

  describe('against a password-protected camera', () => {
    const devices = [];
    after(async () => Promise.all(devices.map((device) => device.close())));

    it('lists the storage and downloads the thumbnail with the digest login', async () => {
      const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
      const device = await startFakeShelly({
        info: { id: 'shellycamera-6ca613788571', mac: '6CA613788571', gen: 3 },
        password: 'secret',
        storageItems: [SNAPSHOT, RECORDING],
        files: { [RECORDING.thumbnail_url]: jpeg },
      });
      devices.push(device);
      const rpc = createRpcClient({ host: device.host, password: 'secret' });

      const result = await fetchThumbnail(rpc, { mediaId: RECORDING.media_id });

      assert.equal(result.path, RECORDING.thumbnail_url);
      assert.equal(result.image, `${CAMERA_IMAGE_PREFIX}${jpeg.toString('base64')}`);
      assert.deepEqual(device.fileDownloads, [RECORDING.thumbnail_url]);
      // Nothing was captured: no file was added to the SD card.
      assert.ok(!device.calls.some((call) => call.method === 'Camera.CaptureImage'));
    });
  });
});
