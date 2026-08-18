// Vercel serverless entry point.
// Vercel doesn't run always-on servers, so instead of app.listen() we hand
// Vercel the exported Express app and it invokes it per request.
const app = require("../server");
module.exports = app;
