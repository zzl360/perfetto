// Copyright (C) 2026 The Android Open Source Project
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import m from 'mithril';
import type {Trace} from '../../public/trace';
import {LONG, NUM} from '../../trace_processor/query_result';

// One displayable access unit. The encoded bytes are NOT held here -- they
// live in the original trace file at (fileOffset, byteLength) and are read on
// demand via Blob.slice() so this process never holds the whole video.
export interface FrameInfo {
  id: number;
  ts: bigint;
  frameNumber: number;
  codec: number; // VideoFrame.Codec: 1 = H264, 2 = HEVC
  isKey: boolean;
  ptsUs: number;
  fileOffset: number;
  byteLength: number;
}

export const FPS_OPTIONS = [1, 5, 10, 15, 30, 60, 120, 240];

// Shared fps across all players in the session.
let sessionFps = 30;

export function getSessionFps(): number {
  return sessionFps;
}
export function setSessionFps(fps: number): void {
  sessionFps = fps;
}

// Player for a single video frame stream (identified by trackId).
//
// Architecture:
//   * trace_processor records, per access unit, only (file_offset, byte_length)
//     extents into the original trace file. No video bytes are held in TP RAM.
//   * The UI reads the bytes for an AU directly from the underlying trace
//     source via `trace.readTraceBytes(off, len)`, which dispatches per source:
//     local Blob.slice() (FILE / ARRAY_BUFFER / URL Range), or a small
//     /trace_bytes HTTP call against the remote trace_processor_shell --httpd.
//     TP is a thin trampoline -- equivalent to handing the UI an mmap'd fd
//     into the trace and doing its own pread().
//   * Seeking opens a short-lived decoder that decodes only the AUs from the
//     nearest preceding key frame up to the target. Playing opens a long-lived
//     decoder that streams AUs sequentially; a paced tick paints each output
//     as it arrives, so playback is smooth and doesn't re-seek per frame.
export class VideoFramePlayer {
  readonly trace: Trace;
  readonly trackUri: string;
  private readonly trackId: number;

  frames: FrameInfo[] = [];
  currentIdx = 0;
  imageUrl?: string;
  playing = false;

  private framesLoaded = false;
  private playbackStartIdx = 0;

  // Decoder configuration (lazy, cached once per session).
  private streamCodec = 0; // 1 = H264, 2 = HEVC
  private configOffset?: number;
  private configLength?: number;
  private codecString?: string; // e.g. avc1.42c00b or hev1.1.6.L93.B0
  private codecConfig?: Uint8Array; // Annex-B SPS/PPS, prepended to key AUs

  // Long-lived decoder state for play(); see startPlayStream().
  private playState?: {
    decoder: VideoDecoderLike;
    queue: VideoFrameLike[]; // ordered outputs not yet painted
    nextOutIdx: number; // display index of queue[0]
    paintTimer?: ReturnType<typeof setInterval>;
    closed: boolean;
  };

  constructor(trace: Trace, trackUri: string, trackId: number) {
    this.trace = trace;
    this.trackUri = trackUri;
    this.trackId = trackId;
  }

  get fps(): number {
    return sessionFps;
  }

  get currentFrame(): FrameInfo | undefined {
    return this.frames[this.currentIdx];
  }

  async ensureFramesLoaded(): Promise<void> {
    if (this.framesLoaded) return;
    const res = await this.trace.engine.query(`
      SELECT id, ts, frame_number AS frameNumber,
             COALESCE(codec, 0) AS codec,
             COALESCE(is_key_frame, 0) AS isKey,
             COALESCE(pts_us, 0) AS ptsUs,
             COALESCE(is_config, 0) AS isConfig,
             COALESCE(file_offset, 0) AS fileOffset,
             COALESCE(byte_length, 0) AS byteLength
      FROM android_video_frames
      WHERE COALESCE(track_id, 0) = ${this.trackId}
      ORDER BY ts
    `);
    const it = res.iter({
      id: NUM,
      ts: LONG,
      frameNumber: NUM,
      codec: NUM,
      isKey: NUM,
      ptsUs: LONG,
      isConfig: NUM,
      fileOffset: LONG,
      byteLength: LONG,
    });
    this.frames = [];
    for (; it.valid(); it.next()) {
      if (it.isConfig) {
        this.configOffset = Number(it.fileOffset);
        this.configLength = Number(it.byteLength);
        if (it.codec) this.streamCodec = it.codec;
        continue;
      }
      if (it.codec) this.streamCodec = it.codec;
      this.frames.push({
        id: it.id,
        ts: it.ts,
        frameNumber: it.frameNumber,
        codec: it.codec,
        isKey: it.isKey !== 0,
        ptsUs: Number(it.ptsUs),
        fileOffset: Number(it.fileOffset),
        byteLength: Number(it.byteLength),
      });
    }
    this.framesLoaded = true;
  }

  async goToId(eventId: number): Promise<void> {
    const idx = this.frames.findIndex((f) => f.id === eventId);
    if (idx >= 0) {
      await this.loadImage(idx);
    }
  }

  // Seek to a single frame. Stops playback; decodes from the nearest preceding
  // key frame up to `idx` with a one-shot decoder.
  async loadImage(idx: number): Promise<void> {
    if (idx < 0 || idx >= this.frames.length) return;
    this.stop();
    this.currentIdx = idx;
    this.clearImageUrl();
    await this.seekDecodeAndPaint(idx);
    m.redraw();
  }

  togglePlay(): void {
    if (this.playing) {
      this.stop();
    } else {
      this.play();
    }
    m.redraw();
  }

  // Smooth playback. Opens one long-lived decoder; feeds AUs in display order
  // starting at the nearest preceding key frame; a paced setInterval paints
  // outputs as they arrive (FIFO matches display order for baseline H.264 +
  // typical HEVC main-tier streams from MediaCodec, which have no reordering
  // in our capture configuration).
  play(): void {
    this.stop();
    this.playing = true;
    this.playbackStartIdx = this.currentIdx;
    void this.startPlayStream(this.currentIdx);
  }

  stop(): void {
    this.playing = false;
    const s = this.playState;
    this.playState = undefined;
    if (s) {
      s.closed = true;
      if (s.paintTimer !== undefined) clearInterval(s.paintTimer);
      try {
        s.decoder.close();
      } catch {
        /* decoder may already be closed */
      }
      for (const f of s.queue) {
        try {
          f.close();
        } catch {
          /* output may already be closed */
        }
      }
    }
  }

  prev(): void {
    if (this.currentIdx > 0) void this.loadImage(this.currentIdx - 1);
  }

  next(): void {
    if (this.currentIdx < this.frames.length - 1) {
      void this.loadImage(this.currentIdx + 1);
    }
  }

  setFps(fps: number): void {
    sessionFps = fps;
    if (this.playing && this.playState) {
      // Re-arm the paint timer at the new cadence; keep the decoder going.
      const s = this.playState;
      if (s.paintTimer !== undefined) clearInterval(s.paintTimer);
      s.paintTimer = setInterval(() => this.tickPaint(), 1000 / sessionFps);
    }
  }

  // ----------------------------------------------------------------------
  // Internals
  // ----------------------------------------------------------------------

  // Read `length` bytes at `offset` directly from the underlying trace
  // source. No SQL, no TP RAM. The Trace API dispatches per source -- local
  // Blob.slice for FILE / ARRAY_BUFFER / URL Range, or a /trace_bytes HTTP
  // call against the remote trace_processor_shell --httpd. This is the core
  // of the trampoline design.
  private readExtent(offset: number, length: number): Promise<Uint8Array> {
    return this.trace.readTraceBytes(offset, length);
  }

  private async ensureCodecConfig(): Promise<boolean> {
    if (this.codecConfig) return true;
    if (this.configOffset === undefined || this.configLength === undefined) {
      return false;
    }
    this.codecConfig = await this.readExtent(
      this.configOffset,
      this.configLength,
    );
    this.codecString =
      this.streamCodec === 2 /* CODEC_HEVC */
        ? hevcCodecStringFromAnnexB(this.codecConfig)
        : avcCodecStringFromAnnexB(this.codecConfig);
    return this.codecConfig.length > 0 && this.codecString !== undefined;
  }

  // Seek path: decode the AUs from the nearest preceding key up to idx, then
  // paint the target output. Decoder is closed before return.
  private async seekDecodeAndPaint(idx: number): Promise<void> {
    const VD = getVideoDecoderCtor();
    const EC = getEncodedVideoChunkCtor();
    if (!VD || !EC) {
      console.warn('VideoFrames: WebCodecs unavailable in this browser');
      return;
    }
    if (!(await this.ensureCodecConfig())) return;

    let k = idx;
    while (k > 0 && !this.frames[k].isKey) k--;

    const datas = await Promise.all(
      this.frames
        .slice(k, idx + 1)
        .map((f) => this.readExtent(f.fileOffset, f.byteLength)),
    );

    const outputs: VideoFrameLike[] = [];
    let decodeErr: unknown;
    const decoder = new VD({
      output: (f) => outputs.push(f),
      error: (e) => {
        decodeErr = e;
      },
    });
    decoder.configure(this.decoderConfig());

    for (let i = 0; i < datas.length; i++) {
      const f = this.frames[k + i];
      // The Annex-B AUs carry no in-band SPS/PPS; prepend the codec config to
      // the (key) chunk that seeds the decoder.
      const data =
        i === 0 ? concatBytes(this.codecConfig!, datas[i]) : datas[i];
      decoder.decode(
        new EC({
          type: f.isKey ? 'key' : 'delta',
          timestamp: f.ptsUs,
          data,
        }),
      );
    }
    try {
      await decoder.flush();
    } catch (e) {
      decodeErr = e;
    }
    try {
      decoder.close();
    } catch {
      /* nothing */
    }
    if (decodeErr !== undefined) {
      console.warn('VideoFrames: decode error', decodeErr);
    }
    // baseline H.264 has no reordering: decode order == display order.
    const target = outputs[idx - k] ?? outputs[outputs.length - 1];
    if (target !== undefined) this.paintFrame(target);
    for (const f of outputs) {
      try {
        f.close();
      } catch {
        /* nothing */
      }
    }
  }

  // Play path: open a long-lived decoder, feed AUs sequentially starting at
  // the nearest preceding key frame, paint outputs at sessionFps cadence.
  private async startPlayStream(fromIdx: number): Promise<void> {
    const VD = getVideoDecoderCtor();
    const EC = getEncodedVideoChunkCtor();
    if (!VD || !EC) return;
    if (!(await this.ensureCodecConfig())) return;

    let k = fromIdx;
    while (k > 0 && !this.frames[k].isKey) k--;

    const state: NonNullable<typeof this.playState> = {
      decoder: undefined as unknown as VideoDecoderLike, // set immediately
      queue: [],
      nextOutIdx: k,
      closed: false,
    };
    state.decoder = new VD({
      output: (f) => {
        if (state.closed) {
          try {
            f.close();
          } catch {
            /* nothing */
          }
          return;
        }
        state.queue.push(f);
      },
      error: (e) => console.warn('VideoFrames: decode error', e),
    });
    state.decoder.configure(this.decoderConfig());
    this.playState = state;
    state.paintTimer = setInterval(() => this.tickPaint(), 1000 / sessionFps);

    // Feed all AUs from k onwards. Reads are awaited serially to avoid
    // flooding memory with concurrent slices; each AU is dropped from JS
    // ownership as soon as decode() copies it into the codec.
    for (let i = k; i < this.frames.length; i++) {
      if (state.closed) return;
      const f = this.frames[i];
      const bytes = await this.readExtent(f.fileOffset, f.byteLength);
      if (state.closed) return;
      const data = i === k ? concatBytes(this.codecConfig!, bytes) : bytes;
      try {
        state.decoder.decode(
          new EC({
            type: f.isKey ? 'key' : 'delta',
            timestamp: f.ptsUs,
            data,
          }),
        );
      } catch (e) {
        console.warn('VideoFrames: decode() threw', e);
        return;
      }
    }
    try {
      await state.decoder.flush();
    } catch {
      /* end-of-stream is fine */
    }
  }

  // Paints the next due output at sessionFps cadence. Outputs before
  // currentIdx (caused by the rewind to the nearest key when play started)
  // are dropped without painting.
  private tickPaint(): void {
    const s = this.playState;
    if (!s) return;
    while (s.queue.length > 0) {
      const out = s.queue.shift()!;
      const outIdx = s.nextOutIdx;
      s.nextOutIdx++;
      if (outIdx < this.currentIdx) {
        try {
          out.close();
        } catch {
          /* nothing */
        }
        continue;
      }
      this.paintFrame(out);
      try {
        out.close();
      } catch {
        /* nothing */
      }
      const advanced = outIdx > this.currentIdx;
      this.currentIdx = outIdx;
      if (advanced) {
        this.trace.selection.selectTrackEvent(
          this.trackUri,
          this.frames[outIdx].id,
        );
      }
      m.redraw();
      if (outIdx >= this.frames.length - 1) {
        this.stop();
        void this.loadImage(this.playbackStartIdx);
      }
      return;
    }
  }

  private decoderConfig(): object {
    return {
      codec: this.codecString!,
      optimizeForLatency: true,
      // Let the browser pick the fastest path. HW decode where available,
      // SW (e.g. headless / sandbox Chrome) otherwise. Both decode the same
      // bitstream identically; performance differs.
      hardwareAcceleration: 'no-preference',
    };
  }

  private paintFrame(frame: VideoFrameLike): void {
    const w = frame.displayWidth || frame.codedWidth;
    const h = frame.displayHeight || frame.codedHeight;
    if (w <= 0 || h <= 0) return;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(frame as unknown as CanvasImageSource, 0, 0);
    this.clearImageUrl();
    // PNG dataURL keeps it simple (no async toBlob+revokeObjectURL races);
    // the frames are small (typically <=720x1280) so size is reasonable.
    this.imageUrl = canvas.toDataURL('image/png');
  }

  private clearImageUrl(): void {
    if (this.imageUrl && this.imageUrl.startsWith('blob:')) {
      URL.revokeObjectURL(this.imageUrl);
    }
    this.imageUrl = undefined;
  }
}

// ----------------------------------------------------------------------
// WebCodecs typing shims + helpers
// ----------------------------------------------------------------------

interface VideoFrameLike {
  displayWidth: number;
  displayHeight: number;
  codedWidth: number;
  codedHeight: number;
  close(): void;
}
interface VideoDecoderLike {
  configure(config: object): void;
  decode(chunk: unknown): void;
  flush(): Promise<void>;
  close(): void;
}
type VideoDecoderInit = {
  output: (f: VideoFrameLike) => void;
  error: (e: unknown) => void;
};

function getVideoDecoderCtor():
  | (new (init: VideoDecoderInit) => VideoDecoderLike)
  | undefined {
  return (self as unknown as {VideoDecoder?: unknown}).VideoDecoder as
    | (new (init: VideoDecoderInit) => VideoDecoderLike)
    | undefined;
}

function getEncodedVideoChunkCtor():
  | (new (init: object) => unknown)
  | undefined {
  return (self as unknown as {EncodedVideoChunk?: unknown})
    .EncodedVideoChunk as (new (init: object) => unknown) | undefined;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

// Build the WebCodecs codec string (avc1.PPCCLL) from an Annex-B buffer that
// contains an SPS NAL (type 7). The three bytes after the NAL header are
// profile_idc, constraint flags, level_idc.
function avcCodecStringFromAnnexB(buf: Uint8Array): string | undefined {
  for (let i = 0; i + 4 < buf.length; i++) {
    const sc3 = buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1;
    const sc4 =
      buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1;
    if (!sc3 && !sc4) continue;
    const p = sc4 ? i + 4 : i + 3;
    if ((buf[p] & 0x1f) === 7 && p + 3 < buf.length) {
      const hex = (n: number) => n.toString(16).padStart(2, '0');
      return `avc1.${hex(buf[p + 1])}${hex(buf[p + 2])}${hex(buf[p + 3])}`;
    }
  }
  return undefined;
}

// Build the WebCodecs codec string (e.g. hev1.1.6.L93.B0) from an Annex-B
// buffer containing an HEVC SPS NAL (type 33). The profile_tier_level begins
// after the 2-byte NAL header + 1 byte (sps_video_parameter_set_id u4,
// sps_max_sub_layers_minus1 u3, sps_temporal_id_nesting_flag u1).
function hevcCodecStringFromAnnexB(buf: Uint8Array): string | undefined {
  for (let i = 0; i + 4 < buf.length; i++) {
    const sc3 = buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1;
    const sc4 =
      buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1;
    if (!sc3 && !sc4) continue;
    const p = sc4 ? i + 4 : i + 3;
    if (((buf[p] >> 1) & 0x3f) !== 33) continue; // not an SPS NAL
    const q = p + 3; // skip 2-byte NAL header + 1 byte before profile_tier_level
    if (q + 12 > buf.length) return undefined;
    const profileSpace = (buf[q] >> 6) & 0x3;
    const tierFlag = (buf[q] >> 5) & 0x1;
    const profileIdc = buf[q] & 0x1f;
    // 32-bit general_profile_compatibility_flags, emitted in reverse bit order.
    let compat =
      ((buf[q + 1] << 24) |
        (buf[q + 2] << 16) |
        (buf[q + 3] << 8) |
        buf[q + 4]) >>>
      0;
    let rev = 0;
    for (let k = 0; k < 32; k++) {
      rev = ((rev << 1) | (compat & 1)) >>> 0;
      compat >>>= 1;
    }
    const levelIdc = buf[q + 11];
    // 6 general_constraint_indicator bytes; trailing zero bytes are omitted.
    const cons: string[] = [];
    let last = -1;
    for (let k = 0; k < 6; k++) {
      const b = buf[q + 5 + k];
      cons.push(b.toString(16).padStart(2, '0').toUpperCase());
      if (b !== 0) last = k;
    }
    const space = ['', 'A', 'B', 'C'][profileSpace];
    const tier = tierFlag ? 'H' : 'L';
    let s = `hev1.${space}${profileIdc}.${rev.toString(16)}.${tier}${levelIdc}`;
    if (last >= 0) s += '.' + cons.slice(0, last + 1).join('.');
    return s;
  }
  return undefined;
}
