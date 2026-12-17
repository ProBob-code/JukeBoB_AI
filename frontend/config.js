// Where the JukeBoB API lives. Empty means "this same server", which is right when the
// backend serves this folder (local development on port 8080, or the Render service itself).
// When the website is hosted on its own (Cloudflare Workers), it calls the Render backend.
// Using a custom domain for the website? Add it to STATIC_HOSTS.
(function () {
    var RENDER_API = 'https://jukebob-api.onrender.com';
    var STATIC_HOSTS = [/\.workers\.dev$/];
    var host = location.hostname;
    window.JUKEBOB_API = STATIC_HOSTS.some(function (re) { return re.test(host); }) ? RENDER_API : '';
})();
