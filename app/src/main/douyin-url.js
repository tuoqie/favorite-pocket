'use strict';

// 分享文本和转写只取首个作品编号。外部投递另行校验域名和编号冲突。
function extractWorkId(url) {
  return url.match(/(?:\/(?:video|note)\/|[?&]modal_id=)(\d{10,24})/)?.[1] || '';
}

module.exports = { extractWorkId };
