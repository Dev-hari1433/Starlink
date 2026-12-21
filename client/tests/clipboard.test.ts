import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  createImageClipboardEntry,
  createTextClipboardEntry,
  extractSingleHttpUrl,
  formatClipboardImageName,
  formatTextMeta,
  inferItemKind,
  parseClipboardData,
  summarizeOfferByKind,
} from '../src/lib/clipboard.js';
import { decodeChunkFrame } from '../src/lib/chunk-frame.js';
import { packSuperBlockFrames } from '../src/lib/transfer-pipeline.js';
import { computeTotalChunks, parseControlMessage } from '../src/lib/transfer-protocol.js';
import { WebRTCSession } from '../src/lib/webrtc-session.js';
import { TransferList } from '../src/components/TransferList.js';
import type { TransferItem } from '../src/types/transfer.js';

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('clipboard helpers & universal delete', () => {
  it('parses text/plain, https URLs, image/png blobs, and OS-copied File items cleanly', () => {
    const fixedNow = new Date(2026, 11, 20, 13, 5, 0); // 2026-12-20 13:05

    assert.equal(
      formatClipboardImageName('image/png', fixedNow),
      'clipboard-image-2026-12-20-1305.png',
    );
    assert.equal(
      formatClipboardImageName('image/jpeg', fixedNow, 2),
      'clipboard-image-2026-12-20-1305-2.jpg',
    );

    // Text/plain paste
    const textEntries = parseClipboardData(
      {
        files: [] as unknown as FileList,
        items: [] as unknown as DataTransferItemList,
        getData: (type: string) => (type === 'text/plain' ? 'Hello FluxDrop 🚀' : ''),
      },
      3,
      fixedNow,
    );
    assert.equal(textEntries.length, 1);
    assert.equal(textEntries[0]!.kind, 'text');
    assert.equal(textEntries[0]!.file.name, 'clipboard-note-3.txt');
    assert.equal(textEntries[0]!.textContent, 'Hello FluxDrop 🚀');

    // Generic pasted screenshot (image/png blob named "image.png")
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'image.png', {
      type: 'image/png',
    });
    const imageEntries = parseClipboardData(
      {
        files: [pngFile] as unknown as FileList,
        items: [] as unknown as DataTransferItemList,
        getData: () => '',
      },
      1,
      fixedNow,
    );
    assert.equal(imageEntries.length, 1);
    assert.equal(imageEntries[0]!.kind, 'image');
    assert.equal(imageEntries[0]!.file.name, 'clipboard-image-2026-12-20-1305.png');

    // OS-copied document file preserves original name & kind: 'file'
    const docFile = new File([new Uint8Array([1, 2, 3])], 'report.pdf', {
      type: 'application/pdf',
    });
    const fileEntries = parseClipboardData(
      {
        files: [docFile] as unknown as FileList,
        items: [] as unknown as DataTransferItemList,
        getData: () => '',
      },
      1,
      fixedNow,
    );
    assert.equal(fileEntries.length, 1);
    assert.equal(fileEntries[0]!.kind, 'file');
    assert.equal(fileEntries[0]!.file.name, 'report.pdf');
  });

  it('detects single valid http/https URLs and rejects unsafe or multi-line text', () => {
    assert.equal(
      extractSingleHttpUrl('  https://example.com/hello?a=1#b  '),
      'https://example.com/hello?a=1#b',
    );
    assert.equal(extractSingleHttpUrl('http://192.168.1.5:5173/'), 'http://192.168.1.5:5173/');
    assert.equal(extractSingleHttpUrl('javascript:alert(1)'), null);
    assert.equal(extractSingleHttpUrl('data:text/html,hi'), null);
    assert.equal(extractSingleHttpUrl('https://a.com\nhttps://b.com'), null);
    assert.equal(extractSingleHttpUrl('Check https://a.com'), null);
  });

  it('summarizes incoming approvals by kind and detects multiline code formatting', () => {
    const summary = summarizeOfferByKind([
      { kind: 'file', type: 'application/pdf', name: 'a.pdf' },
      { kind: 'file', type: 'application/zip', name: 'b.zip' },
      { kind: 'image', type: 'image/png', name: 'shot.png' },
      { kind: 'text', type: 'text/plain', name: 'clipboard-note-1.txt' },
    ]);
    assert.equal(summary.files, 2);
    assert.equal(summary.images, 1);
    assert.equal(summary.texts, 1);
    assert.equal(summary.label, '2 files, 1 screenshot, 1 text note');

    assert.equal(formatTextMeta('const x = 1;\nreturn x;').isMultilineCode, true);
    assert.equal(formatTextMeta('Just a quick note').isMultilineCode, false);
    assert.equal(inferItemKind('image/webp', 'photo.webp'), 'image');
  });

  it('round-trips kind: text (UTF-8 + emoji) and kind: image through manifest validation, chunk framing, and SHA-256', async () => {
    const unicodeText = 'FluxDrop 🚀 日本語 — café\nconst ok = true;\nLine 3 ✅';
    const textEntry = createTextClipboardEntry(unicodeText, 1);
    const textBytes = new Uint8Array(await textEntry.file.arrayBuffer());
    const textHash = sha256Hex(textBytes);

    const imgBytes = new Uint8Array(2048);
    for (let i = 0; i < imgBytes.length; i++) imgBytes[i] = (i * 19) & 0xff;
    const imgEntry = createImageClipboardEntry(new Blob([imgBytes], { type: 'image/png' }));

    const chunkSize = 16_372;
    const manifestJson = JSON.stringify({
      type: 'manifest',
      batchId: 'clip-1',
      files: [
        {
          id: 't1',
          name: textEntry.file.name,
          size: textBytes.byteLength,
          type: 'text/plain;charset=utf-8',
          totalChunks: computeTotalChunks(textBytes.byteLength, chunkSize),
          chunkSize,
          kind: 'text',
        },
        {
          id: 'i1',
          name: imgEntry.file.name,
          size: imgBytes.byteLength,
          type: 'image/png',
          totalChunks: computeTotalChunks(imgBytes.byteLength, chunkSize),
          chunkSize,
          kind: 'image',
        },
      ],
    });

    const parsed = parseControlMessage(manifestJson);
    assert.equal(parsed?.type, 'manifest');
    if (parsed?.type !== 'manifest') return;
    assert.equal(parsed.files[0]!.kind, 'text');
    assert.equal(parsed.files[1]!.kind, 'image');

    // Invalid kind must be rejected
    const badKind = parseControlMessage(
      JSON.stringify({
        type: 'manifest',
        batchId: 'bad',
        files: [
          {
            id: 'x',
            name: 'x.bin',
            size: 10,
            type: 'application/octet-stream',
            totalChunks: 1,
            chunkSize,
            kind: 'executable',
          },
        ],
      }),
    );
    assert.equal(badKind, null);

    // Frame, decode, reassemble, decode UTF-8, and verify SHA-256
    const packedText = packSuperBlockFrames(0, 0, chunkSize, textBytes);
    const reassembledText = new Uint8Array(textBytes.byteLength);
    for (const pkt of packedText) {
      const dec = decodeChunkFrame(pkt.frame);
      assert.equal(dec.fileIndex, 0);
      reassembledText.set(dec.payload, dec.chunkIndex * chunkSize);
    }
    assert.equal(sha256Hex(reassembledText), textHash);
    assert.equal(new TextDecoder('utf-8').decode(reassembledText), unicodeText);

    const packedImg = packSuperBlockFrames(1, 0, chunkSize, imgBytes);
    const reassembledImg = new Uint8Array(imgBytes.byteLength);
    for (const pkt of packedImg) {
      const dec = decodeChunkFrame(pkt.frame);
      assert.equal(dec.fileIndex, 1);
      reassembledImg.set(dec.payload, dec.chunkIndex * chunkSize);
    }
    assert.equal(sha256Hex(reassembledImg), sha256Hex(imgBytes));
  });

  it('renders Delete button consistently on RAM/Blob, OPFS, FSA, Text/Link, and Image items and updates Save All counts', () => {
    const items: TransferItem[] = [
      {
        id: 'ram-1',
        fileIndex: 0,
        name: 'small-photo.jpg',
        size: 300_000,
        type: 'image/jpeg',
        kind: 'image',
        storageBackend: 'memory',
        totalChunks: 5,
        bytesTransferred: 300_000,
        speedBytesPerSec: 0,
        speedMbps: 0,
        etaSec: 0,
        status: 'completed',
        sha256Verified: true,
        downloadUrl: 'blob:ram-1',
        previewUrl: 'blob:ram-1',
      },
      {
        id: 'opfs-1',
        fileIndex: 1,
        name: 'big-video.mp4',
        size: 25_000_000,
        type: 'video/mp4',
        kind: 'file',
        storageBackend: 'opfs',
        opfsTempName: 'directdrop-tmp-1-abc.bin',
        totalChunks: 400,
        bytesTransferred: 25_000_000,
        speedBytesPerSec: 0,
        speedMbps: 0,
        etaSec: 0,
        status: 'completed',
        sha256Verified: true,
        downloadUrl: 'blob:opfs-1',
      },
      {
        id: 'fsa-1',
        fileIndex: 2,
        name: 'saved-doc.pdf',
        size: 12_000_000,
        type: 'application/pdf',
        kind: 'file',
        storageBackend: 'fsa',
        savedDirectly: true,
        totalChunks: 200,
        bytesTransferred: 12_000_000,
        speedBytesPerSec: 0,
        speedMbps: 0,
        etaSec: 0,
        status: 'completed',
        sha256Verified: true,
      },
      {
        id: 'txt-1',
        fileIndex: 3,
        name: 'clipboard-note-1.txt',
        size: 24,
        type: 'text/plain;charset=utf-8',
        kind: 'text',
        storageBackend: 'memory',
        totalChunks: 1,
        bytesTransferred: 24,
        speedBytesPerSec: 0,
        speedMbps: 0,
        etaSec: 0,
        status: 'completed',
        sha256Verified: true,
        textContent: 'https://fluxdrop.app/docs',
        downloadUrl: 'blob:txt-1',
      },
    ];

    const html = renderToStaticMarkup(
      React.createElement(TransferList, {
        items,
        role: 'receiver',
        batchActive: false,
        speedUnit: 'MBps',
        onSaveAll: () => {},
        onDeleteItem: () => {},
      }),
    );

    assert.ok(html.includes('Delete received item: small-photo.jpg'));
    assert.ok(html.includes('Delete received item: big-video.mp4'));
    assert.ok(html.includes('Remove from list: saved-doc.pdf'));
    assert.ok(html.includes('Delete received item: clipboard-note-1.txt'));
    assert.ok(html.includes('Copy Text'));
    assert.ok(html.includes('Open Link'));
    assert.ok(html.includes('Save .txt'));
    assert.ok(html.includes('Preview small-photo.jpg'));
    assert.ok(html.includes('Save All (3)'));

    // Removing one savable item updates Save All count from 3 to 2
    const htmlAfterDelete = renderToStaticMarkup(
      React.createElement(TransferList, {
        items: items.slice(1),
        role: 'receiver',
        batchActive: false,
        speedUnit: 'MBps',
        onSaveAll: () => {},
        onDeleteItem: () => {},
      }),
    );
    assert.ok(htmlAfterDelete.includes('Save All (2)'));

    // Clearing all items renders clean empty state
    const htmlEmpty = renderToStaticMarkup(
      React.createElement(TransferList, {
        items: [],
        role: 'receiver',
        showClearedEmpty: true,
        batchActive: false,
        speedUnit: 'MBps',
      }),
    );
    assert.ok(htmlEmpty.includes('All received items cleared'));
  });

  it('WebRTCSession.deleteReceivedItem cleans up RAM/Blob and OPFS items without disconnecting', () => {
    const revokedUrls: string[] = [];
    const origRevoke = URL.revokeObjectURL;
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };

    try {
      const session = new WebRTCSession(() => {});
      const workerMessages: unknown[] = [];
      const internal = session as unknown as {
        state: {
          role: 'receiver';
          phase: 'connected';
          transfers: TransferItem[];
          receivedClearedAll: boolean;
        };
        postReceiver: (cmd: unknown) => void;
      };
      internal.postReceiver = (cmd) => workerMessages.push(cmd);
      internal.state.role = 'receiver';
      internal.state.phase = 'connected';
      internal.state.transferState = 'completed';
      internal.state.transfers = [
        {
          id: 'ram-id',
          fileIndex: 0,
          name: 'note.txt',
          size: 100,
          type: 'text/plain',
          kind: 'text',
          storageBackend: 'memory',
          totalChunks: 1,
          bytesTransferred: 100,
          speedBytesPerSec: 0,
          speedMbps: 0,
          etaSec: 0,
          status: 'completed',
          blob: new Blob(['hello']),
          downloadUrl: 'blob:ram-url',
        },
        {
          id: 'opfs-id',
          fileIndex: 1,
          name: 'movie.mp4',
          size: 50_000_000,
          type: 'video/mp4',
          kind: 'file',
          storageBackend: 'opfs',
          opfsTempName: 'directdrop-tmp-1-xyz.bin',
          totalChunks: 1000,
          bytesTransferred: 50_000_000,
          speedBytesPerSec: 0,
          speedMbps: 0,
          etaSec: 0,
          status: 'completed',
          blob: new Blob(['x']),
          downloadUrl: 'blob:opfs-url',
        },
      ];

      session.deleteReceivedItem('ram-id');
      assert.deepEqual(revokedUrls, ['blob:ram-url']);
      assert.equal(session.getSnapshot().transfers.length, 1);
      assert.equal(session.getSnapshot().receivedClearedAll, false);
      assert.equal(session.getSnapshot().phase, 'connected');
      assert.equal(workerMessages.length, 0);

      session.deleteReceivedItem('opfs-id');
      assert.deepEqual(revokedUrls, ['blob:ram-url', 'blob:opfs-url']);
      assert.deepEqual(workerMessages, [
        { type: 'delete-opfs', tempName: 'directdrop-tmp-1-xyz.bin' },
      ]);
      assert.equal(session.getSnapshot().transfers.length, 0);
      assert.equal(session.getSnapshot().receivedClearedAll, true);
      assert.equal(session.getSnapshot().phase, 'connected');
    } finally {
      URL.revokeObjectURL = origRevoke;
    }
  });
});
