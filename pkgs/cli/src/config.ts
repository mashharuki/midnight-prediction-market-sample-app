// This file is part of midnightntwrk/example-counter.
// Copyright (C) 2025 Midnight Foundation
// SPDX-License-Identifier: Apache-2.0
// Licensed under the Apache License, Version 2.0 (the "License");
// You may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import path from "node:path";
import { DEFAULT_PROOF_SERVER_URL, MIDNIGHT_NETWORK_ENDPOINTS } from "shared";
export const currentDir = path.resolve(new URL(import.meta.url).pathname, "..");

export interface Config {
  /** Passed to providers.config and the wallet SDK (replaces setNetworkId). */
  readonly networkId: string;
  readonly logDir: string;
  readonly indexer: string;
  readonly indexerWS: string;
  readonly node: string;
  readonly proofServer: string;
}

const logDirFor = (network: string) =>
  path.resolve(
    currentDir,
    "..",
    "logs",
    network,
    `${new Date().toISOString()}.log`,
  );

export class StandaloneConfig implements Config {
  networkId = "undeployed";
  logDir = logDirFor("standalone");
  indexer = MIDNIGHT_NETWORK_ENDPOINTS.undeployed.indexer;
  indexerWS = MIDNIGHT_NETWORK_ENDPOINTS.undeployed.indexerWS;
  node = "http://127.0.0.1:9944";
  proofServer = DEFAULT_PROOF_SERVER_URL;
}

export class PreviewConfig implements Config {
  networkId = "preview";
  logDir = logDirFor("preview");
  indexer = MIDNIGHT_NETWORK_ENDPOINTS.preview.indexer;
  indexerWS = MIDNIGHT_NETWORK_ENDPOINTS.preview.indexerWS;
  node = MIDNIGHT_NETWORK_ENDPOINTS.preview.node;
  proofServer = MIDNIGHT_NETWORK_ENDPOINTS.preview.proofServer;
}

export class PreprodConfig implements Config {
  networkId = "preprod";
  logDir = logDirFor("preprod");
  indexer = MIDNIGHT_NETWORK_ENDPOINTS.preprod.indexer;
  indexerWS = MIDNIGHT_NETWORK_ENDPOINTS.preprod.indexerWS;
  node = MIDNIGHT_NETWORK_ENDPOINTS.preprod.node;
  proofServer = MIDNIGHT_NETWORK_ENDPOINTS.preprod.proofServer;
}
