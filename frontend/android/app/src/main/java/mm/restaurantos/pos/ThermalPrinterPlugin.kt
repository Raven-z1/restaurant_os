package mm.restaurantos.pos

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothManager
import android.content.Context
import android.os.Build
import android.util.Base64
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.net.InetSocketAddress
import java.net.Socket
import java.util.UUID

@CapacitorPlugin(
    name = "ThermalPrinter",
    permissions = [
        Permission(
            strings = [Manifest.permission.BLUETOOTH_CONNECT],
            alias = "bluetoothConnect"
        )
    ]
)
class ThermalPrinterPlugin : Plugin() {

    private val ioScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private val sppUuid: UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")

    private fun getBluetoothAdapter(): BluetoothAdapter? {
        val manager = context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
        return manager?.adapter
    }

    private fun needsBluetoothConnectPermission(): Boolean {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
            getPermissionState("bluetoothConnect") != PermissionState.GRANTED
    }

    @PluginMethod
    fun printLanTcp(call: PluginCall) {
        val ip = call.getString("ip")?.trim()
        val port = call.getInt("port") ?: 9100
        val dataBase64 = call.getString("dataBase64")
        val timeoutMs = call.getInt("timeoutMs") ?: 3500

        if (ip.isNullOrEmpty() || dataBase64.isNullOrEmpty()) {
            call.reject("ip and dataBase64 are required")
            return
        }

        ioScope.launch {
            var socket: Socket? = null
            try {
                val payload = Base64.decode(dataBase64, Base64.DEFAULT)
                socket = Socket()
                socket.connect(InetSocketAddress(ip, port), timeoutMs)
                socket.soTimeout = timeoutMs
                val out = socket.getOutputStream()
                out.write(payload)
                out.flush()
                val res = JSObject()
                res.put("ok", true)
                res.put("bytesSent", payload.size)
                call.resolve(res)
            } catch (e: Exception) {
                call.reject("LAN printer $ip:$port unreachable: ${e.message ?: "IO error"}", e)
            } finally {
                try {
                    socket?.close()
                } catch (_: Exception) {
                }
            }
        }
    }

    @PluginMethod
    fun checkLanPrinter(call: PluginCall) {
        val ip = call.getString("ip")?.trim()
        val port = call.getInt("port") ?: 9100
        if (ip.isNullOrEmpty()) {
            call.reject("ip is required")
            return
        }

        ioScope.launch {
            var socket: Socket? = null
            val online = try {
                socket = Socket()
                socket.connect(InetSocketAddress(ip, port), 2000)
                true
            } catch (_: Exception) {
                false
            } finally {
                try {
                    socket?.close()
                } catch (_: Exception) {
                }
            }
            val res = JSObject()
            res.put("online", online)
            call.resolve(res)
        }
    }

    @PluginMethod
    fun listPairedBluetooth(call: PluginCall) {
        if (needsBluetoothConnectPermission()) {
            requestPermissionForAlias("bluetoothConnect", call, "bluetoothListCallback")
            return
        }
        resolvePairedDevices(call)
    }

    @PermissionCallback
    private fun bluetoothListCallback(call: PluginCall) {
        if (needsBluetoothConnectPermission()) {
            call.reject("BLUETOOTH_CONNECT permission is required to list paired printers")
            return
        }
        resolvePairedDevices(call)
    }

    @SuppressLint("MissingPermission")
    private fun resolvePairedDevices(call: PluginCall) {
        ioScope.launch {
            try {
                val adapter = getBluetoothAdapter()
                if (adapter == null) {
                    call.reject("Bluetooth adapter is unavailable on this device")
                    return@launch
                }
                val devicesArray = JSArray()
                val bonded = adapter.bondedDevices ?: emptySet()
                for (device in bonded) {
                    val obj = JSObject()
                    obj.put("name", device.name ?: "Unknown Device")
                    obj.put("macAddress", device.address)
                    devicesArray.put(obj)
                }
                val res = JSObject()
                res.put("devices", devicesArray)
                call.resolve(res)
            } catch (e: Exception) {
                call.reject("Failed to list Bluetooth devices: ${e.message}", e)
            }
        }
    }

    @PluginMethod
    fun printBluetoothSpp(call: PluginCall) {
        if (needsBluetoothConnectPermission()) {
            requestPermissionForAlias("bluetoothConnect", call, "bluetoothPrintCallback")
            return
        }
        executeBluetoothPrint(call)
    }

    @PermissionCallback
    private fun bluetoothPrintCallback(call: PluginCall) {
        if (needsBluetoothConnectPermission()) {
            call.reject("BLUETOOTH_CONNECT permission denied")
            return
        }
        executeBluetoothPrint(call)
    }

    @SuppressLint("MissingPermission")
    private fun executeBluetoothPrint(call: PluginCall) {
        val macAddress = call.getString("macAddress")?.trim()
        val dataBase64 = call.getString("dataBase64")
        if (macAddress.isNullOrEmpty() || dataBase64.isNullOrEmpty()) {
            call.reject("macAddress and dataBase64 are required")
            return
        }

        ioScope.launch {
            val adapter = getBluetoothAdapter()
            if (adapter == null) {
                call.reject("Bluetooth adapter is unavailable")
                return@launch
            }
            var btSocket: android.bluetooth.BluetoothSocket? = null
            try {
                if (adapter.isDiscovering) {
                    adapter.cancelDiscovery()
                }
                val payload = Base64.decode(dataBase64, Base64.DEFAULT)
                val device = adapter.getRemoteDevice(macAddress)
                btSocket = device.createRfcommSocketToServiceRecord(sppUuid)
                btSocket.connect()

                val output = btSocket.outputStream
                val chunkSize = 512
                var offset = 0
                while (offset < payload.size) {
                    val end = minOf(offset + chunkSize, payload.size)
                    output.write(payload, offset, end - offset)
                    offset = end
                    if (offset < payload.size) {
                        delay(20)
                    }
                }
                output.flush()
                delay(250)

                val res = JSObject()
                res.put("ok", true)
                res.put("bytesSent", payload.size)
                call.resolve(res)
            } catch (e: Exception) {
                call.reject("Bluetooth print to $macAddress failed: ${e.message ?: "SPP error"}", e)
            } finally {
                try {
                    btSocket?.close()
                } catch (_: Exception) {
                }
            }
        }
    }
}
