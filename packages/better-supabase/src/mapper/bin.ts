import { fileURLToPath } from "node:url";

import { serve } from "./rpc.ts";
import { mapperHandlers } from "./server.ts";

serve(
  mapperHandlers({
    env: process.env,
    packagedMarker: fileURLToPath(
      new URL("../../schema-types/schema.bsb", import.meta.url),
    ),
  }),
  process.stdin,
  process.stdout,
  () => {
    process.exit(0);
  },
);
