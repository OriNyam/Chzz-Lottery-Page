import { handleAuth, type AuthEnv } from "../../_shared/auth";

export const onRequest: PagesFunction<AuthEnv> = ({ request, env }) => handleAuth(request, env);
