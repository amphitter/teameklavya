/**
 * Security headers for the API (Helmet 8).
 *
 * The API answers with JSON, images and redirects — never with a page. Its
 * Content-Security-Policy says exactly that: `default-src 'none'` means that
 * if anything ever manages to make the API origin render a document (an
 * uploaded file with a lying extension, an error page from a future route),
 * that document cannot load a script, a style, a frame or a form, and cannot
 * be framed itself. A policy that blocks everything is the right policy for a
 * host whose only job is data.
 *
 * `cross-origin` for Cross-Origin-Resource-Policy is the one exception, and
 * it is deliberate: event posters and avatars are served from this origin and
 * embedded by the frontend on another.
 */
const apiHelmetOptions = () => ({
  crossOriginResourcePolicy: { policy: "cross-origin" },

  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'none'"],
      baseUri: ["'none'"],
      formAction: ["'none'"],
      frameAncestors: ["'none'"],
    },
  },

  // Two years, subdomains included. The API is only ever reached over HTTPS
  // (Render terminates TLS), and a browser that has seen this once will refuse
  // to talk to this host in the clear.
  strictTransportSecurity: {
    maxAge: 63072000,
    includeSubDomains: true,
    preload: true,
  },

  referrerPolicy: { policy: "no-referrer" },
});

module.exports = { apiHelmetOptions };
