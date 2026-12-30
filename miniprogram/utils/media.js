const { call, ownerRequest, ownerToken } = require('./client');
async function uploadPhotos(files) {
  const photos = [];
  for (const file of files) {
    const base64 = await new Promise((resolve, reject) =>
      wx.getFileSystemManager().readFile({
        filePath: file.tempFilePath,
        encoding: 'base64',
        success: (r) => resolve(r.data),
        fail: () => reject(new Error('读取照片失败，请重新选择')),
      })
    );
    const mime = base64.startsWith('iVBOR')
      ? 'image/png'
      : base64.startsWith('/9j/')
        ? 'image/jpeg'
        : '';
    if (!mime) throw new Error('请使用JPEG或PNG图片');
    const result = await call('/api/media', 'POST', { mime, base64 });
    if (typeof result.id !== 'string' || !result.id.startsWith('media:'))
      throw new Error('照片上传结果未确认，请重试');
    photos.push(result.id);
  }
  return photos;
}
async function photoPath(id, owner = false) {
  if (!/^media:[a-f0-9-]{36}$/.test(id)) throw new Error('照片编号无效');
  const token = ownerToken();
  const pathName = '/api/media/' + id.slice(6);
  const image = owner ? await ownerRequest(pathName) : await call(pathName);
  if (owner && (!token || token !== ownerToken())) throw new Error('登录已失效');
  if (!['image/jpeg', 'image/png'].includes(image.mime) || typeof image.base64 !== 'string')
    throw new Error('照片内容不完整，请重新加载');
  const path = `${wx.env.USER_DATA_PATH}/preview-${Date.now()}-${Math.random().toString(36).slice(2)}.${image.mime === 'image/png' ? 'png' : 'jpg'}`;
  await new Promise((resolve, reject) =>
    wx.getFileSystemManager().writeFile({
      filePath: path,
      data: image.base64,
      encoding: 'base64',
      success: resolve,
      fail: () => reject(new Error('照片保存失败，请检查剩余空间')),
    })
  );
  return path;
}
function clearPreviews(paths) {
  if (!paths) return;
  for (const path of paths.splice(0)) {
    // 清理失败不覆盖此前的业务结果，联调时可通过控制台发现文件系统问题。
    try {
      wx.getFileSystemManager().unlink({
        filePath: path,
        fail: () => console.warn('预览文件清理失败'),
      });
    } catch {
      console.warn('预览文件清理失败');
    }
  }
}
module.exports = { uploadPhotos, photoPath, clearPreviews };
