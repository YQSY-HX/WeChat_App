const client = require('./client');
const { rejected, message, error } = require('./errors');
const { money, decorate } = require('./order-view');
const { uploadPhotos, photoPath } = require('./media');
function key(prefix) {
  return (
    prefix +
    '-' +
    Date.now() +
    '-' +
    Math.random().toString(36).slice(2) +
    Math.random().toString(36).slice(2)
  );
}
module.exports = {
  ...client,
  key,
  money,
  decorate,
  uploadPhotos,
  photoPath,
  rejected,
  message,
  error,
};
