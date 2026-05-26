/*
 * Copyright (C) 2026 The Android Open Source Project
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

#include "src/trace_processor/importers/proto/video_frame_module.h"

#include <cstdint>

#include "perfetto/base/logging.h"
#include "perfetto/protozero/field.h"
#include "perfetto/trace_processor/ref_counted.h"
#include "perfetto/trace_processor/trace_blob.h"
#include "perfetto/trace_processor/trace_blob_view.h"

#include "src/trace_processor/importers/proto/track_event_tracker.h"
#include "src/trace_processor/storage/trace_storage.h"
#include "src/trace_processor/types/trace_processor_context.h"

#include "protos/perfetto/trace/android/video_frame.pbzero.h"
#include "protos/perfetto/trace/trace_packet.pbzero.h"

namespace perfetto::trace_processor {

using protos::pbzero::TracePacket;
using protos::pbzero::VideoFrame;

VideoFrameModule::VideoFrameModule(ProtoImporterModuleContext* mc,
                                   TraceProcessorContext* context,
                                   TrackEventTracker* track_event_tracker)
    : ProtoImporterModule(mc),
      context_(context),
      track_event_tracker_(track_event_tracker) {
  RegisterForField(TracePacket::kVideoFrameFieldNumber);
}

VideoFrameModule::~VideoFrameModule() = default;

void VideoFrameModule::ParseTracePacketData(const TracePacket::Decoder& decoder,
                                            int64_t ts,
                                            const TracePacketData& data,
                                            uint32_t field_id) {
  if (field_id != TracePacket::kVideoFrameFieldNumber) {
    return;
  }
  VideoFrame::Decoder frame(decoder.video_frame());

  uint64_t track_uuid = frame.has_track_uuid() ? frame.track_uuid() : 0u;
  auto opt_track_id = track_event_tracker_->InternDescriptorTrackInstant(
      track_uuid, kNullStringId,
      decoder.has_trusted_packet_sequence_id()
          ? std::make_optional(decoder.trusted_packet_sequence_id())
          : std::nullopt);
  if (!opt_track_id) {
    return;
  }

  tables::AndroidVideoFramesTable::Row row;
  row.ts = ts;
  row.frame_number =
      frame.has_frame_number() ? static_cast<int64_t>(frame.frame_number()) : 0;
  row.track_id = *opt_track_id;

  // Each VideoFrame is either a codec_config (decoder setup, is_config = 1,
  // emitted once per stream) OR one access unit (au_data, with codec /
  // is_key_frame / pts_us). The bytes stay in the original trace file; we
  // only record (file_offset, byte_length).
  protozero::ConstBytes payload = {};
  if (frame.has_au_data()) {
    payload = frame.au_data();
    row.codec = frame.has_codec() ? static_cast<int32_t>(frame.codec()) : 0;
    row.is_key_frame = frame.is_key_frame() ? 1 : 0;
    if (frame.has_pts_us()) {
      row.pts_us = static_cast<int64_t>(frame.pts_us());
    }
  } else if (frame.has_codec_config()) {
    payload = frame.codec_config();
    row.codec = frame.has_codec() ? static_cast<int32_t>(frame.codec()) : 0;
    row.is_config = 1;
  }

  if (payload.size > 0) {
    // file_offset = file offset of the chunk owning these bytes
    //             + offset of `payload.data` within that chunk.
    const TraceBlobView& packet = data.packet;
    const RefPtr<TraceBlob>& tb = packet.blob();
    const uint8_t* base = tb->data();
    PERFETTO_DCHECK(payload.data >= base &&
                    payload.data + payload.size <= base + tb->size());
    row.file_offset = static_cast<int64_t>(
        tb->file_offset() + static_cast<uint64_t>(payload.data - base));
    row.byte_length = static_cast<int64_t>(payload.size);
  }

  context_->storage->mutable_video_frames_table()->Insert(row);
}

}  // namespace perfetto::trace_processor
