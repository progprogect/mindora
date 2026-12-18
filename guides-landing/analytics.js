/* AI Creator Guides — analytics shared by landing.html and thanks.html.
 * - UTM labels of the link (utm_source / utm_medium / utm_campaign ...) are kept in localStorage and sent to checkout,
 *   so a sale carries the source (Instagram direct via ManyChat, profile bio, a given reel) into Stripe and our orders.
 * - Events go to Google Tag Manager (dataLayer) and, when the server injected a key, to PostHog.
 * window.GL = { utm, track(name, props) } */
(function () {
  var w = window;
  w.dataLayer = w.dataLayer || [];

  var utm = {};
  new URLSearchParams(location.search).forEach(function (v, k) {
    if (Object.keys(utm).length < 10 && /^utm_[a-z_]{1,30}$/.test(k) && v) utm[k] = String(v).slice(0, 500);
  });
  try {
    if (Object.keys(utm).length) localStorage.setItem('gl_utm', JSON.stringify(utm));
    else utm = JSON.parse(localStorage.getItem('gl_utm') || '{}') || {};
  } catch (e) {}

  var cfg = w.GUIDES_ANALYTICS || {};
  if (cfg.posthogKey) {
    !(function (t, e) {
      var o, n, p, r;
      e.__SV ||
        ((w.posthog = e),
        (e._i = []),
        (e.init = function (i, s, a) {
          function g(t, e) {
            var o = e.split('.');
            2 == o.length && ((t = t[o[0]]), (e = o[1])),
              (t[e] = function () {
                t.push([e].concat(Array.prototype.slice.call(arguments, 0)));
              });
          }
          ((p = t.createElement('script')).type = 'text/javascript'),
            (p.crossOrigin = 'anonymous'),
            (p.async = !0),
            (p.src = s.api_host.replace('.i.posthog.com', '-assets.i.posthog.com') + '/static/array.js'),
            (r = t.getElementsByTagName('script')[0]).parentNode.insertBefore(p, r);
          var u = e;
          for (
            void 0 !== a ? (u = e[a] = []) : (a = 'posthog'),
              u.people = u.people || [],
              u.toString = function (t) {
                var e = 'posthog';
                return 'posthog' !== a && (e += '.' + a), t || (e += ' (stub)'), e;
              },
              u.people.toString = function () {
                return u.toString(1) + '.people (stub)';
              },
              o = 'init capture register register_once unregister identify reset get_distinct_id opt_in_capturing opt_out_capturing'.split(' '),
              n = 0;
            n < o.length;
            n++
          )
            g(u, o[n]);
          e._i.push([i, s, a]);
        }),
        (e.__SV = 1));
    })(document, w.posthog || []);
    w.posthog.init(cfg.posthogKey, {
      api_host: cfg.posthogHost || 'https://us.i.posthog.com',
      capture_pageview: true,
      persistence: 'localStorage',
    });
  }

  function track(name, props) {
    var data = Object.assign({ page: 'alik-ai-creator' }, utm, props || {});
    w.dataLayer.push(Object.assign({ event: name }, data));
    if (w.posthog && cfg.posthogKey) w.posthog.capture(name, data);
  }

  w.GL = { utm: utm, track: track };
  if (!/\/thanks\/?$/.test(location.pathname)) track('guides_view', { lang: new URLSearchParams(location.search).get('lang') || (function () { try { return localStorage.getItem('gl_lang') || ''; } catch (e) { return ''; } })() });
})();
