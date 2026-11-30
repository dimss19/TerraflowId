// Publisher MQTT server -> perangkat (kontrak alur v2, lihat spesifikasi §2):
//   terraflow/<id>/cmd  QoS 1, tidak retained  - perintah {id, type, exp, ...}
//   terraflow/<id>/ack  QoS 1, tidak retained  - {upto, ok} setelah data/data bulk
// Topik lama (config/interval, command/*, calibration/set, data/bulk/ack)
// sudah dihapus dari firmware dan backend.

// Di-require secara lazy: subscriber.js juga me-require modul yang memakai
// publisher, sehingga require di level atas menghasilkan circular import
// (getMqttClient masih undefined saat modul dimuat).
function getClient() {
  return require('./subscriber').getMqttClient();
}

/**
 * Helper publish tunggal: cek koneksi, kirim payload, log, resolve.
 * @param {string} topic
 * @param {object|string} body objek akan di-JSON-kan; string dikirim apa adanya
 * @param {object} opts opsi MQTT (default qos 1)
 * @param {string} logMsg
 */
function publishRaw(topic, body, opts, logMsg) {
  const client = getClient();
  if (!client || !client.connected) {
    return Promise.reject(new Error('MQTT client is not connected to broker'));
  }

  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    client.publish(topic, payload, { qos: 1, retain: false, ...opts }, (err) => {
      if (err) return reject(err);
      if (logMsg) console.log(`[MQTT Publisher] ${logMsg} -> ${topic}`);
      resolve({ success: true, topic, payload });
    });
  });
}

/**
 * Kirim satu perintah ke perangkat.
 * @param {object} message { id, type, exp, ...payload }
 */
function publishCommandMessage(deviceId, message) {
  return publishRaw(
    `terraflow/${deviceId}/cmd`,
    message,
    {},
    `Sent cmd ${message.type} (${message.id})`
  );
}

/**
 * Konfirmasi penyimpanan data ke perangkat.
 * @param {{upto:number, ok:boolean}} ack
 */
function publishAck(deviceId, ack) {
  return publishRaw(
    `terraflow/${deviceId}/ack`,
    { upto: ack.upto, ok: Boolean(ack.ok) },
    {},
    `ack upto=${ack.upto} ok=${Boolean(ack.ok)}`
  );
}

/**
 * Hapus pesan retained lama `config/interval` (alur v1). Payload kosong +
 * retain = broker membuang pesan retained untuk topik tersebut.
 */
function clearRetainedInterval(deviceId) {
  return publishRaw(`terraflow/${deviceId}/config/interval`, '', { retain: true }, null);
}

module.exports = {
  publishCommandMessage,
  publishAck,
  clearRetainedInterval,
};
