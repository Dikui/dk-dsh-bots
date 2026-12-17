// On-demand rich component bundle (`assets/deep-view-rich.js`).
// Loaded lazily over `/api/deep-view/deep-view-rich.js` (or configured route) so host
// client bundles stay lean on cold start while Flow, Math, and Map stay available.
export { MathView } from './math.jsx'
export { FlowView } from './flow.jsx'
export { MapView } from './map.jsx'
