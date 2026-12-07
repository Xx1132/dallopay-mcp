import { Attribution } from "ox/erc8021";

// Read at runtime so DALLOPAY_ENV_FILE and stdio/HTTP configuration work alike.
export function baseDataSuffix(env: NodeJS.ProcessEnv = process.env) {
  return Attribution.toDataSuffix({
    codes: [env.NEXT_PUBLIC_BASE_BUILDER_CODE || "bc_khfhbxfb"],
  });
}
