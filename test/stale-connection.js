'use strict';
// Stellt eine still gestorbene SMB-Verbindung nach: Ein Mini-SMB2-Server antwortet auf bestehenden
// Verbindungen ploetzlich nicht mehr (ohne sie zu schliessen), neue Verbindungen funktionieren.
// Erwartung: Der Client gibt die tote Verbindung auf und verbindet neu.
// Aufruf: node test/stale-connection.js   (braucht keinen echten SMB-Server, dauert ca. 40 s)
var net = require('net');
var assert = require('assert');
var pool = require('../service/smbpool');
var bytes = require('../service/lib/bytes');

var sockets = [];
var connections = 0;

function type2() {
  var m = bytes.alloc(48);
  new Buffer('NTLMSSP\0', 'binary').copy(m, 0);
  m.writeUInt32LE(2, 8);
  m.writeUInt32LE(48, 16);
  m.writeUInt32LE(0x00000201, 20);
  m.writeUInt32LE(48, 44);
  return m;
}

function reply(sock, req, status, frameLen, fill) {
  var f = bytes.alloc(frameLen);
  req.copy(f, 0, 0, 64);
  f.writeUInt32LE(status >>> 0, 8);
  f.writeUInt16LE(64, 14);
  f.writeUInt32LE(1, 16);
  if (fill) fill(f);
  var head = bytes.alloc(4);
  head.writeUInt32BE(f.length, 0);
  sock.write(Buffer.concat([head, f]));
}

function handle(sock, req) {
  var cmd = req.readUInt16LE(12);
  if (cmd === 0) return reply(sock, req, 0, 128, function (f) { f.writeUInt16LE(0x0210, 68); });
  if (cmd === 1) {
    sock.setups = (sock.setups || 0) + 1;
    if (sock.setups > 1) return reply(sock, req, 0, 72);
    var blob = type2();
    return reply(sock, req, 0xC0000016, 72 + blob.length, function (f) {
      f.writeUInt16LE(72, 68);
      f.writeUInt16LE(blob.length, 70);
      blob.copy(f, 72);
    });
  }
  if (cmd === 5) return reply(sock, req, 0, 152);                 // CREATE
  if (cmd === 14) return reply(sock, req, 0x80000006, 72);        // QUERY_DIRECTORY: Ordner leer
  return reply(sock, req, 0, 80);                                 // TREE_CONNECT, CLOSE, ECHO
}

var server = net.createServer(function (sock) {
  connections++;
  sockets.push(sock);
  var buf = new Buffer(0);
  sock.on('error', function () {});
  sock.on('data', function (d) {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
      var len = buf.readUInt32BE(0);
      var req = buf.slice(4, 4 + len);
      buf = buf.slice(4 + len);
      if (!sock.mute) handle(sock, req);
    }
  });
});

function mute() { sockets.forEach(function (s) { s.mute = true; }); }

server.listen(0, '127.0.0.1', function () {
  var share = { host: '127.0.0.1', port: server.address().port, share: 'S', username: 'u', password: 'p' };
  function list(cb) {
    var t = Date.now();
    pool.run(share, function (client, done) { client.readdir('', done); }, function (err, entries) {
      cb(err, entries, (Date.now() - t) / 1000);
    });
  }

  list(function (err) {
    assert.ifError(err);
    assert.strictEqual(connections, 1);
    console.log('ok  erste Auflistung');

    // Fall 1: Verbindung stirbt, waehrend sie als frisch gilt: Zeitueberschreitung, dann neu verbinden
    mute();
    list(function (err2, e2, secs) {
      assert.ifError(err2);
      assert.strictEqual(connections, 2);
      assert.ok(secs > 20 && secs < 35, 'Dauer ' + secs);
      console.log('ok  frisch gestorbene Verbindung: neu verbunden nach ' + secs.toFixed(1) + ' s');

      // Fall 2: laenger ungenutzt: die Lebenszeichen-Abfrage erkennt es schnell
      mute();
      var client;
      pool.connect(share, function () {});
      setImmediate(function () {
        pool.connect(share, function (e, c) {
          client = c;
          client.lastReceived = Date.now() - 60000;
          list(function (err3, e3, secs3) {
            assert.ifError(err3);
            assert.strictEqual(connections, 3);
            assert.ok(secs3 < 8, 'Dauer ' + secs3);
            console.log('ok  alte tote Verbindung: neu verbunden nach ' + secs3.toFixed(1) + ' s');
            pool.closeAll();
            process.exit(0);
          });
        });
      });
    });
  });
});

setTimeout(function () {
  console.error('FEHLER: Anfrage haengt (Zeitueberschreitung des Tests)');
  process.exit(1);
}, 60000);
