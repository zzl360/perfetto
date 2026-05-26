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

#ifndef SRC_TRACE_PROCESSOR_IMPORTERS_PROTO_VIDEO_FRAME_MODULE_H_
#define SRC_TRACE_PROCESSOR_IMPORTERS_PROTO_VIDEO_FRAME_MODULE_H_

#include <cstdint>

#include "src/trace_processor/importers/common/parser_types.h"
#include "src/trace_processor/importers/proto/proto_importer_module.h"

#include "protos/perfetto/trace/trace_packet.pbzero.h"

namespace perfetto::trace_processor {

class TraceProcessorContext;
class TrackEventTracker;

// Parses top-level TracePacket.video_frame (field 133) messages. Records, per
// access unit / codec_config, only a (file_offset, byte_length) extent into
// the original trace file in AndroidVideoFramesTable; the encoded bytes are
// never copied into trace_processor RAM. The UI reads bytes on demand via
// Trace.readTraceBytes() and feeds them to WebCodecs.
//
// Tracks are interned through TrackEventTracker (owned by TrackEventModule and
// shared here) keyed on VideoFrame.track_uuid, so the rows JOIN cleanly with
// any TrackDescriptor naming the source display.
class VideoFrameModule : public ProtoImporterModule {
 public:
  VideoFrameModule(ProtoImporterModuleContext* module_context,
                   TraceProcessorContext* context,
                   TrackEventTracker* track_event_tracker);
  ~VideoFrameModule() override;

  void ParseTracePacketData(const protos::pbzero::TracePacket::Decoder& decoder,
                            int64_t ts,
                            const TracePacketData& data,
                            uint32_t field_id) override;

 private:
  TraceProcessorContext* const context_;
  TrackEventTracker* const track_event_tracker_;
};

}  // namespace perfetto::trace_processor

#endif  // SRC_TRACE_PROCESSOR_IMPORTERS_PROTO_VIDEO_FRAME_MODULE_H_
