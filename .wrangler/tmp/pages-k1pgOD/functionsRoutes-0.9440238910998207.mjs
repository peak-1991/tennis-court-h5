import { onRequestGet as __api_venues_js_onRequestGet } from "C:\\Users\\peak\\Desktop\\test\\functions\\api\\venues.js"

export const routes = [
    {
      routePath: "/api/venues",
      mountPath: "/api",
      method: "GET",
      middlewares: [],
      modules: [__api_venues_js_onRequestGet],
    },
  ]