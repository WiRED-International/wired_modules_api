const yauzl = require('yauzl');

const LIMITS = Object.freeze({
  inputBytes: 10 * 1024 * 1024,
  entryBytes: 10 * 1024 * 1024,
  expandedBytes: 40 * 1024 * 1024,
  xmlBytes: 4 * 1024 * 1024,
  entries: 256,
  compressionRatio: 200,
  timeoutMs: 5000,
});

class DocxParseError extends Error {
  constructor(code, message) { super(message); this.name = 'DocxParseError'; this.code = code; }
}

// Read sequentially without writing files. Even unused parts are size-checked
// and streamed through yauzl's decompressed-size validation.
function readDocxParts(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    return Promise.reject(new DocxParseError('INVALID_DOCX', 'A nonempty document buffer is required.'));
  }
  if (buffer.length > LIMITS.inputBytes) {
    return Promise.reject(new DocxParseError('DOCX_LIMIT_EXCEEDED', 'Document exceeds the upload size limit.'));
  }
  return new Promise((resolve, reject) => {
    let zip, activeStream, finished = false, entries = 0, declaredBytes = 0, actualBytes = 0;
    const parts = new Map(), names = new Set();
    const finish = (error) => {
      if (finished) return;
      finished = true; clearTimeout(timer);
      if (activeStream) activeStream.destroy();
      if (zip) zip.close();
      if (error) reject(error instanceof DocxParseError ? error : new DocxParseError('INVALID_DOCX', 'Invalid or corrupted DOCX archive.'));
      else resolve(parts);
    };
    const limit = () => finish(new DocxParseError('DOCX_LIMIT_EXCEEDED', 'Document exceeds archive safety limits.'));
    const timer = setTimeout(limit, LIMITS.timeoutMs);
    yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true, strictFileNames: true }, (error, archive) => {
      if (finished) { if (archive) archive.close(); return; }
      if (error) return finish(error);
      zip = archive;
      zip.on('error', finish);
      zip.on('end', () => finish());
      if (zip.entryCount > LIMITS.entries) return limit();
      zip.on('entry', entry => {
        if (finished) return;
        const name = entry.fileName;
        declaredBytes += entry.uncompressedSize;
        if (++entries > LIMITS.entries || declaredBytes > LIMITS.expandedBytes ||
            entry.uncompressedSize > LIMITS.entryBytes ||
            entry.uncompressedSize / Math.max(1, entry.compressedSize) > LIMITS.compressionRatio) return limit();
        if (names.has(name) || name.split('/').includes('..') || name.startsWith('/') ||
            name.includes('\\') || /\0/.test(name) || ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000) {
          return finish(new DocxParseError('INVALID_DOCX', 'Duplicate or unsafe archive entry.'));
        }
        names.add(name);
        if (entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod)) {
          return finish(new DocxParseError('UNSUPPORTED_DOCX', 'Encrypted or unsupported ZIP entries are not accepted.'));
        }
        if (/vbaproject|^word\/embeddings\//i.test(name)) {
          return finish(new DocxParseError('UNSUPPORTED_DOCX', 'Macros and embedded objects are not supported.'));
        }
        const wanted = name === 'word/document.xml' || name === '[Content_Types].xml';
        if (wanted && entry.uncompressedSize > LIMITS.xmlBytes) return limit();
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) return finish(streamError);
          if (finished) { stream.destroy(); return; }
          activeStream = stream;
          let size = 0;
          const chunks = [];
          stream.on('error', finish);
          stream.on('data', chunk => {
            size += chunk.length; actualBytes += chunk.length;
            if (size > LIMITS.entryBytes || actualBytes > LIMITS.expandedBytes ||
                (wanted && size > LIMITS.xmlBytes)) return limit();
            if (wanted) chunks.push(chunk);
          });
          stream.on('end', () => {
            activeStream = null;
            if (finished) return;
            if (wanted) parts.set(name, Buffer.concat(chunks));
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

module.exports = { readDocxParts, DocxParseError, LIMITS };
