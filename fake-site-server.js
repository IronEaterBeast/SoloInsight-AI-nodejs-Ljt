const path = require('path');
const express = require('express');

const app = express();
const port = 3100;

app.use(express.static(path.join(__dirname, 'fake-site')));

app.listen(port, () => {
  console.log(`Fake site running at http://localhost:${port}`);
});
