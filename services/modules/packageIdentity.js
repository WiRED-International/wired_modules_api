const yauzl = require('yauzl');
const { PassThrough } = require('stream');
const { TextDecoder } = require('util');
const { GetObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const { s3Client, healthMapBucket, region, moduleZipPrefix } = require('../s3/s3Client');

const MANIFEST_LIMIT = 8 * 1024 * 1024;
const crcTable = Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});
function crc32(buffer) {
  let value = 0xffffffff;
  for (const byte of buffer) value = (value >>> 8) ^ crcTable[(value ^ byte) & 255];
  return (value ^ 0xffffffff) >>> 0;
}
class PackageIdentityError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
function parseManifest(buffer) {
  let data;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer)); }
  catch { throw new PackageIdentityError('Invalid compiler module.json: expected valid UTF-8 JSON.'); }
  const id = data?.module_id;
  if (!data || Array.isArray(data) || typeof data !== 'object'
      || !(typeof id === 'string' || (Number.isSafeInteger(id) && id >= 0))
      || !String(id).trim() || Array.from(String(id).trim()).length > 255
      || typeof data.module_title !== 'string' || !data.module_title.trim()
      || Array.from(data.module_title.trim()).length > 255
      || /[\u0000-\u001f\u007f]/.test(String(id) + data.module_title)) {
    throw new PackageIdentityError('Invalid compiler module.json: module_id and module_title must be nonempty text of at most 255 characters (module_id may also be an integer).');
  }
  return { module_id: String(id).trim(), module_title: data.module_title.trim() };
}
function assertIdentity(metadata, record, replacement = false) {
  if (!metadata) return;
  if (String(record.module_id ?? '').trim() !== metadata.module_id) {
    throw new PackageIdentityError('The compiler package Module ID does not match the module record. Select a package with the matching internal module ID.');
  }
  if (String(record.name ?? '').trim() !== metadata.module_title) {
    throw new PackageIdentityError(replacement
      ? 'The compiler package title does not match the existing Module Name. Replacement cannot change the module identity or title.'
      : 'The Module Name must match module_title in the compiler package.');
  }
}
function normalizeModuleId(value) {
  if (value == null || value === '') return null;
  if (!(typeof value === 'string' || (Number.isSafeInteger(value) && value >= 0))
      || Array.from(String(value).trim()).length > 255 || /[\u0000-\u001f\u007f]/.test(String(value))) {
    throw new PackageIdentityError('Module ID must be text of at most 255 characters.');
  }
  return String(value).trim() || null;
}
async function assertAvailable(Modules, value, excludeId) {
  const id = normalizeModuleId(value);
  if (id == null) return;
  const { Op, fn, col, where } = require('sequelize');
  const duplicate = await Modules.findOne({ where: {
    [Op.and]: [where(fn('trim', col('module_id')), id)],
    ...(excludeId != null ? { id: { [Op.ne]: excludeId } } : {}),
  }, attributes: ['id'] });
  if (duplicate) throw new PackageIdentityError('A module with this external Module ID already exists, including archived modules.', 409);
}

// Read only the root manifest; media files are never decompressed or extracted.
function readManifest(open) {
  return new Promise((resolve, reject) => {
    let zip, stream, metadata = null, found = false, done = false, timer;
    const finish = (error) => {
      if (done) return;
      done = true; clearTimeout(timer);
      stream?.destroy(); zip?.close();
      if (error) reject(error instanceof PackageIdentityError ? error
        : new PackageIdentityError('Invalid module ZIP or compiler manifest. Please select a valid package.'));
      else resolve(metadata);
    };
    timer = setTimeout(() => finish(new PackageIdentityError('Module ZIP inspection timed out. Please try again.')), 60000);
    open((error, archive) => {
      if (done) { archive?.close(); return; }
      if (error) return finish(error);
      zip = archive;
      zip.on('error', finish);
      zip.on('end', () => finish());
      if (zip.entryCount > 50000) return finish(new PackageIdentityError('Module ZIP has too many entries.'));
      zip.on('entry', entry => {
        if (entry.fileName !== 'module.json') { zip.readEntry(); return; }
        if (found) return finish(new PackageIdentityError('Invalid compiler package: duplicate root module.json.'));
        found = true;
        if (entry.uncompressedSize > MANIFEST_LIMIT || entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod)) {
          return finish(new PackageIdentityError('Invalid compiler module.json: encrypted, unsupported, or larger than 8 MiB.'));
        }
        zip.openReadStream(entry, (err, input) => {
          if (err) return finish(err);
          if (done) { input.destroy(); return; }
          stream = input;
          const chunks = []; let size = 0;
          input.on('error', finish);
          input.on('data', chunk => {
            size += chunk.length;
            if (size > MANIFEST_LIMIT) return finish(new PackageIdentityError('Compiler module.json exceeds 8 MiB.'));
            chunks.push(chunk);
          });
          input.on('end', () => {
            stream = null;
            if (done) return;
            try {
              const buffer = Buffer.concat(chunks);
              if (crc32(buffer) !== entry.crc32) throw new PackageIdentityError('Invalid compiler module.json: ZIP checksum mismatch.');
              metadata = parseManifest(buffer);
            }
            catch (err) { return finish(err); }
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}
const zipOptions = { lazyEntries: true, validateEntrySizes: true, strictFileNames: true };
const inspectFile = path => readManifest(callback => yauzl.open(path, zipOptions, callback));

function objectKey(link) {
  const prefix = `https://${healthMapBucket}.s3.${region}.amazonaws.com/`;
  if (typeof link !== 'string' || !link.startsWith(prefix)) {
    throw new PackageIdentityError('The module package must be in the configured S3 bucket.');
  }
  const key = link.slice(prefix.length);
  if (!key.startsWith(moduleZipPrefix) || !key.toLowerCase().endsWith('.zip') || /\.\.|[?#]/.test(key)) {
    throw new PackageIdentityError('Invalid module package S3 key.');
  }
  return key;
}
async function inspectObject(link, head) {
  const key = objectKey(link);
  const object = head || await s3Client.send(new HeadObjectCommand({ Bucket: healthMapBucket, Key: key }));
  if (!Number.isSafeInteger(object.ContentLength) || object.ContentLength <= 0) throw new PackageIdentityError('Module ZIP is empty or has an invalid size.');
  // Range reads avoid downloading large media packages into backend memory.
  class S3Reader extends yauzl.RandomAccessReader {
    constructor() { super(); this.bytes = 0; }
    _readStreamForRange(start, end) {
      const output = new PassThrough();
      this.bytes += end - start;
      if (this.bytes > 32 * 1024 * 1024) {
        process.nextTick(() => output.destroy(new PackageIdentityError('Module ZIP metadata exceeds the inspection limit.')));
        return output;
      }
      s3Client.send(new GetObjectCommand({ Bucket: healthMapBucket, Key: key,
        Range: `bytes=${start}-${end - 1}`, IfMatch: object.ETag }))
        .then(result => {
          if (!result.Body) { output.destroy(new PackageIdentityError('Unable to read module ZIP from S3.')); return; }
          if (output.destroyed) { result.Body.destroy(); return; }
          output.on('close', () => result.Body.destroy());
          result.Body.on('error', err => output.destroy(err));
          result.Body.pipe(output);
        }).catch(err => output.destroy(err));
      return output;
    }
  }
  return readManifest(callback => yauzl.fromRandomAccessReader(new S3Reader(), object.ContentLength, zipOptions, callback));
}
function identityStatus(error) {
  return error.status || (error.name === 'SequelizeUniqueConstraintError' ? 409 : 500);
}
function identityMessage(error) {
  if (error.name === 'SequelizeUniqueConstraintError' && error.errors?.some(item => item.path === 'module_id')) {
    return 'A module with this external Module ID already exists, including archived modules.';
  }
  return error.message;
}
module.exports = { PackageIdentityError, parseManifest, assertIdentity, normalizeModuleId,
  assertAvailable, inspectFile, inspectObject, objectKey, identityStatus, identityMessage };
