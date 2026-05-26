-- Copyright 2026 The Android Open Source Project
--
-- Licensed under the Apache License, Version 2.0 (the "License");
-- you may not use this file except in compliance with the License.
-- You may obtain a copy of the License at
--
--     https://www.apache.org/licenses/LICENSE-2.0
--
-- Unless required by applicable law or agreed to in writing, software
-- distributed under the License is distributed on an "AS IS" BASIS,
-- WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
-- See the License for the specific language governing permissions and
-- limitations under the License.

-- Video frames captured from the device display. Each row is one screen
-- change: one H.264/HEVC access unit (plus a one-off codec_config row per
-- stream, is_config = 1).
--
-- The payload bytes (au_data or codec_config) are NOT held by trace_processor:
-- each row records a (file_offset, byte_length) extent into the original trace
-- file. The UI reads the bytes on demand via Blob.slice() and feeds them to
-- WebCodecs.
CREATE PERFETTO TABLE android_video_frames(
  -- Row id.
  id ID(__intrinsic_video_frames.id),
  -- Timestamp of the frame capture (boot-time instant the screen changed).
  ts TIMESTAMP,
  -- Sequential frame number within the capture session.
  frame_number LONG,
  -- Reference to the track table (from TrackEvent.track_uuid).
  track_id JOINID(track.id),
  -- Display name of the track (from TrackDescriptor).
  track_name STRING,
  -- Codec (1 = H264, 2 = HEVC).
  codec LONG,
  -- 1 if the access unit is a key frame (IDR).
  is_key_frame LONG,
  -- Codec presentation timestamp of the access unit, microseconds.
  pts_us LONG,
  -- 1 if this row carries codec_config (decoder setup), not a frame.
  is_config LONG,
  -- Byte offset of the payload (au_data or codec_config) in the original
  -- trace file. Pair with byte_length and read directly from the file.
  file_offset LONG,
  -- Byte length of the payload at file_offset.
  byte_length LONG
)
AS
SELECT
  vf.id,
  vf.ts,
  vf.frame_number,
  vf.track_id,
  t.name AS track_name,
  vf.codec,
  vf.is_key_frame,
  vf.pts_us,
  vf.is_config,
  vf.file_offset,
  vf.byte_length
FROM __intrinsic_video_frames AS vf
JOIN track AS t
  ON vf.track_id = t.id;
