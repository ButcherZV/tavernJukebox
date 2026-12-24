// Startup file for cPanel/Passenger, which may load it with require() and so can't take server.js directly.
import('./server.js').catch((error) => {
  console.error(error);
  process.exit(1);
});
