const { randomUUID } = require('node:crypto');
const { BusinessError, fail } = require('./errors');
function upload(repo, actor, data) {
  if (typeof data.base64 !== 'string' || !['image/jpeg', 'image/png'].includes(data.mime))
    throw new BusinessError('仅支持JPEG或PNG图片');
  const bytes = Buffer.from(data.base64, 'base64');
  if (bytes.length < 8 || bytes.length > 3 * 1024 * 1024)
    throw new BusinessError('图片不能超过3MB');
  const valid =
    data.mime === 'image/png'
      ? bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (!valid) throw new BusinessError('图片内容与格式不匹配');
  const id = randomUUID();
  repo.saveMedia(id, actor.id, data.mime, bytes.toString('base64'));
  return { id: 'media:' + id };
}
function read(repo, actor, id) {
  const media = repo.media(id);
  if (!media || (media.owner_id !== actor.id && actor.role !== 'owner'))
    throw new BusinessError('图片不存在', 404);
  return { mime: media.mime, base64: media.data };
}
function verifyPhotos(repo, actor, photos = []) {
  if (!Array.isArray(photos) || photos.length > 3) fail('最多上传3张售后图片');
  for (const id of photos) {
    const media =
      typeof id === 'string' && id.startsWith('media:') ? repo.media(id.slice(6)) : null;
    if (!media || media.owner_id !== actor.id) throw new BusinessError('售后图片不存在或无权使用');
  }
}
module.exports = { upload, read, verifyPhotos };
