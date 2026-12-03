// -----------------------------------------------------------------------------
// Camera thumbnails (Shelly Cam S1CM) -> Gladys camera image.
//
// What the camera does on a motion, recorded on a real S1CM:
//   NotifyEvent  camera:0 media_ready  image/jpeg  media_id A
//   NotifyStatus camera:0 {motion: true}                       (4 ms later)
//   NotifyStatus camera:0 {motion: false}                      (~3 s later)
//   NotifyEvent  camera:0 media_ready  video/mp4   media_id B  (clip, ~20 s)
//
// `Storage.List` never lists picture A on its own: the thumbnail only shows
// up once the clip is complete, as the `thumbnail_url` of recording B. So the
// thumbnail is fetched on the `video/mp4` event, ~20 s after the motion; the
// motion itself is published at once and does not wait for it.
//
// The file is reached through `Storage.List` (its `url`): the direct
// `Storage.GetMediaPath` answers "Permission denied: streamer channel only!".
// Nothing is ever captured on request: the live view of the dashboard widget
// is the last thumbnail, so no file is added to the SD card behind the user.
// -----------------------------------------------------------------------------

/** Prefix of the image string Gladys expects. */
export const CAMERA_IMAGE_PREFIX = 'image/jpg;base64,';

/**
 * Bound of the Gladys core on the FULL image string (prefix + base64), not on
 * the JPEG: base64 grows data by a third, so a JPEG over ~115 KB is refused.
 */
export const MAX_CAMERA_IMAGE_LENGTH = 150 * 1024;

/**
 * Path of a media file on the device, from a `Storage.List` result.
 *
 * A thumbnail can appear as an item of its own (`type: image`, its own
 * `media_id`) or as the `thumbnail_url` of the recording it belongs to; both
 * shapes are accepted.
 *
 * @param {object[]} items the `items` of `Storage.List`
 * @param {string} mediaId the `media_id` of the `media_ready` event
 * @returns {string|undefined} the absolute path of the JPEG, e.g. `/storage/...jpg`
 */
export function findThumbnailPath(items, mediaId) {
  if (!Array.isArray(items) || !mediaId) {
    return undefined;
  }
  const own = items.find((item) => item?.media_id === mediaId);
  if (own) {
    return own.type === 'image' ? own.url : own.thumbnail_url;
  }
  const embedded = items.find(
    (item) => typeof item?.thumbnail_url === 'string' && item.thumbnail_url.includes(mediaId),
  );
  return embedded?.thumbnail_url;
}

/**
 * Path of the most recent picture the camera holds: a standalone image or the
 * thumbnail of a recording, whichever is newer. Ordered by `ts` rather than
 * trusting the listing order.
 * @param {object[]} items the `items` of `Storage.List`
 * @returns {string|undefined} the absolute path of the JPEG
 */
export function latestThumbnailPath(items) {
  if (!Array.isArray(items)) {
    return undefined;
  }
  const pictures = items
    .map((item) => ({
      ts: Number(item?.ts) || 0,
      path: item?.type === 'image' ? item.url : item?.thumbnail_url,
    }))
    .filter((picture) => typeof picture.path === 'string' && picture.path.startsWith('/'));
  pictures.sort((a, b) => b.ts - a.ts);
  return pictures[0]?.path;
}

/**
 * Turn a JPEG into the string Gladys accepts, or explain why it cannot be.
 * @param {Buffer} jpeg the JPEG bytes
 * @returns {{image?: string, reason?: string}} the image string, or the reason it was refused
 */
export function toCameraImage(jpeg) {
  if (!Buffer.isBuffer(jpeg) || jpeg.length === 0) {
    return { reason: 'empty file' };
  }
  const image = `${CAMERA_IMAGE_PREFIX}${jpeg.toString('base64')}`;
  if (image.length > MAX_CAMERA_IMAGE_LENGTH) {
    return {
      reason:
        `${Math.round(jpeg.length / 1024)} KB JPEG is over the Gladys image limit ` +
        `(${MAX_CAMERA_IMAGE_LENGTH / 1024} KB once encoded, ~115 KB of JPEG)`,
    };
  }
  return { image };
}

/**
 * Download a thumbnail from the camera and encode it for Gladys.
 *
 * Without a `mediaId`, the most recent picture on the SD card is used: that is
 * the live view after a restart, before the first motion refills the cache.
 *
 * @param {object} rpc the device RPC client (`call` + `download`)
 * @param {object} [options] what to fetch
 * @param {number} [options.cameraId] the `camera:N` / `storage:N` index
 * @param {string} [options.mediaId] the `media_id` of a `media_ready` event
 * @returns {Promise<{image?: string, reason?: string, path?: string}>} the image, or why there is none
 */
export async function fetchThumbnail(rpc, { cameraId = 0, mediaId } = {}) {
  const listing = await rpc.call('Storage.List', { id: cameraId });
  const items = listing?.items;
  const path = mediaId ? findThumbnailPath(items, mediaId) : latestThumbnailPath(items);
  if (!path) {
    return {
      reason: mediaId ? `media ${mediaId} not in Storage.List` : 'no picture on the SD card',
    };
  }
  const jpeg = await rpc.download(path);
  return { ...toCameraImage(jpeg), path };
}
