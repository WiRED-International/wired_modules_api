// Controlled OOXML packages, not a reconstruction of the unavailable example.
const { deflateRawSync } = require('zlib');
const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const escapeXml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const paragraph = text => `<w:p><w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
const cell = text => `<w:tc>${String(text).split('\n').map(paragraph).join('')}</w:tc>`;
const row = cells => `<w:tr>${cells.map(cell).join('')}</w:tr>`;
const headers = ['English question', 'English answer', 'Translated question', 'Translated answer'];
const table = (rows, columns = headers) => `<w:tbl>${row(columns)}${rows.map(row).join('')}</w:tbl>`;
const documentXml = body => `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${WORD_NS}"><w:body>${body}</w:body></w:document>`;
const contentTypes = '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Small ZIP fixture writer with explicit corrupt-metadata controls for safety tests.
function zip(entries) {
  const localParts = [], directory = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.from(entry.data || ''), name = Buffer.from(entry.name);
    const method = entry.method ?? 8;
    const compressed = method === 0 ? data : deflateRawSync(data);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50); localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(entry.flags || 0, 6); localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(crc32(data), 14); localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.size ?? data.length, 22); localHeader.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(0x0314, 4); central.writeUInt16LE(20, 6);
    localHeader.copy(central, 8, 6, 28);
    central.writeUInt32LE(entry.attributes || 0, 38); central.writeUInt32LE(offset, 42);
    localParts.push(localHeader, name, compressed); directory.push(central, name);
    offset += localHeader.length + name.length + compressed.length;
  }
  const directoryBuffer = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directoryBuffer.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, directoryBuffer, end]);
}
const packageEntries = body => [
  { name: '[Content_Types].xml', data: contentTypes },
  { name: '_rels/.rels', data: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
  { name: 'word/document.xml', data: documentXml(body) },
];
const docx = body => zip(packageEntries(body));
module.exports = { docx, zip, packageEntries, paragraph, row, cell, table, headers, documentXml, contentTypes };
