/*
 * Copyright (C) 2019 The Android Open Source Project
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

#ifndef SRC_TRACE_PROCESSOR_RPC_HTTPD_H_
#define SRC_TRACE_PROCESSOR_RPC_HTTPD_H_

#include <memory>
#include <string>
#include <vector>
#include "src/trace_processor/rpc/rpc.h"

namespace perfetto::trace_processor {

class TraceProcessor;

// Starts a RPC server that handles requests using protobuf-over-HTTP.
// It takes control of the calling thread and does not return.
//
// `rpc` is the Rpc instance that will handle the requests.
// `listen_ip` is the ip address which http server will listen on,
// it can be an ipv4 or an ipv6 or a domain.
// `port_number` is the port which http server will listen on.
// `additional_cors_origins` is a list of origins to allow for CORS requests, in
// addition to the default origins defined in httpd.cc.
// `trace_file_path`, if non-empty, is the path of the trace file the server is
// running on; the HTTP server exposes /trace_bytes?offset=N&length=M so UI
// plugins can read raw bytes (e.g. opaque payloads referenced by extents in
// trace_processor tables) directly from the file without TP holding them.
void RunHttpRPCServer(Rpc& rpc,
                      const std::string& trace_file_path,
                      const std::string& listen_ip,
                      const std::string& port_number,
                      const std::vector<std::string>& additional_cors_origins);

}  // namespace perfetto::trace_processor

#endif  // SRC_TRACE_PROCESSOR_RPC_HTTPD_H_
