module.exports = {
  apps: [{
    name: 'attendance',
    script: 'node_modules/.bin/next',
    args: 'start',
    instances: 'max',
    exec_mode: 'cluster',
    // 3001, NOT 3000.
    //
    // This app shares a server with around thirty others behind one nginx.
    // Port 3000 belongs to race-auto-india-production-version — a different
    // application, on a different version of Next, in a different folder.
    // nginx sends worklens.raceinnovations.in to 127.0.0.1:3001, and the
    // start script in package.json has always said `next start -p 3001`.
    //
    // This file said 3000. So every pm2 instance tried to bind a port another
    // application already held, exited before it was even given a pid, and
    // after fifteen attempts pm2 marked all eight 'errored'. The site stayed
    // up regardless, because the app had been started by hand on 3001 outside
    // pm2 — which is also why deploying appeared to do nothing for a month.
    // The deploy pulled and built new code, but the process serving the site
    // was not pm2's to restart, so it carried on serving the build it had
    // started with.
    //
    // Before changing this number, check what else is on the box. The port
    // next door is somebody else's production site.
    env: { NODE_ENV: 'production', PORT: 3001 }
  }]
}
