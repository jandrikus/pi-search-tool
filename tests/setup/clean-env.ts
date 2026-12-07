// The tools call a shared search-headless service when SEARCH_HEADLESS_API_URL
// is set. The tests drive a fake local CLI, so a machine configured for the
// shared service must not reach them.
delete process.env.SEARCH_HEADLESS_API_URL;
delete process.env.SEARCH_HEADLESS_API_TOKEN;
