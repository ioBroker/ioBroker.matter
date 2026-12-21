# BLE proxy with noble

Gives the controller of the ioBroker matter adapter the Bluetooth radio of another computer. This program runs on the computer with the Bluetooth hardware, for example a Raspberry Pi near the devices. It connects to the matter adapter and carries out its Bluetooth commands with [noble](https://github.com/stoprocent/noble).

```
matter adapter  ◀── WebSocket ws://<ioBroker>:5580/ble ──  noble-ble-proxy.mjs  ── Bluetooth ──▶  Matter device
```

## Start

1. In the matter adapter, open the Bluetooth dialog of the **Controller** tab, choose **BLE proxy (WebSocket)**, enter the IP address to listen on (`0.0.0.0` for all, only in a network you trust: the protocol has no login) and enable BLE.
2. On the computer with Bluetooth (Node.js 22 or newer):

```bash
npm install
sudo node noble-ble-proxy.mjs --server ws://192.168.1.10:5580/ble --hci-id 0
```

`--hci-id` is only needed on Linux with more than one Bluetooth adapter. Instead of `sudo`, node can get the right to use the adapter: `sudo setcap cap_net_raw+eip $(eval readlink -f $(which node))`. No other program may use the same Bluetooth adapter at that time.

It also works with matterjs-server, whose protocol it speaks.

## The important part: `write_and_subscribe`

The Bluetooth handshake of Matter (BTP) consists of a write to C1 and a subscription to C2, where the device sends its answer. The answer does not wait until the write was reported over the network and the command to subscribe came back. So both are one command, and the proxy does them directly one after the other:

```js
this.#listen(connection, handle, source); // 1. before anything is sent
await this.#inTurn(connection, async () => {
    await target.writeAsync(value, false); // 2. resolves with the write response of the device
    await source.subscribeAsync(); // 3. immediately enable the indications
});
// 4. only now answer the command
```

What to keep in mind in an own proxy:

- **Listen before the write.** The indication can arrive before `subscribeAsync()` resolves, and noble drops values that nobody listens to.
- **Write with response** to C1. Matter devices do not accept anything else there.
- **Nothing in between.** Run the operations of a connection one after the other, and the two steps as one of them.
- **Report the MTU of the link**, or 23 if it is not known. The controller sizes its packets by it.
- **Pause the scan** while connecting. Many Bluetooth adapters cannot do both.
- **Keep the order** of the binary data frames. If one cannot be written, end the connection.
