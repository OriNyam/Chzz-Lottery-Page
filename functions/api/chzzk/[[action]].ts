import { handleOfficialApi, type AuthEnv } from "../../_shared/auth";

export const onRequest: PagesFunction<AuthEnv> = ({ request, env }) => handleOfficialApi(request, env);
