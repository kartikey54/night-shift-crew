SonarQube Cloud's quality gate on main is still ERROR: new_duplicated_lines_density 4.4% (limit 3%). The 3 new duplicated lines are in test/app.router.js, inside the mergeParams tests (around lines 305-400): each test repeats the same route handler body
  var keys = sortedParamKeys(req);
  res.send(keys.map(function (k) { return [k, req.params[k]] }));
so SonarQube sees duplicated blocks that include changed lines.
Smallest fix: replace the `sortedParamKeys` helper at the top of the file with a handler helper, for example
  function sendSortedParams (req, res) {
    var keys = Object.keys(req.params).sort(function (a, b) { return a.localeCompare(b) })
    res.send(keys.map(function (k) { return [k, req.params[k]] }))
  }
and use it directly as the route handler where the handler did only that (`router.get('/:action', sendSortedParams)`), and call `sendSortedParams(req, res)` in the one place it sits inside another callback. Do not change any test name, URL or expected value. Run `npm test --silent -- --exit` (1290 passing; if 1 or 2 unrelated supertest tests fail with 401/404 from another local server, rerun, that is a known flaky environment) and `npx eslint test/app.router.js`. Leave the change uncommitted. Finish with a short summary.
