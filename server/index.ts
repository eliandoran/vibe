/** Entry point — see `bootstrap.ts` for what starting up actually involves. */

import { installShutdownHandlers, startServer } from "./bootstrap.ts";

startServer();
installShutdownHandlers();
