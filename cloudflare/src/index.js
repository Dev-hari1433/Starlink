// Serves the built landing page. The signaling server that used to live here is gone.
export default {
  fetch(request, env) {
    return env.ASSETS.fetch(request);
  },
};
