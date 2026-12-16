package expo.modules.t3hubvoice

import android.util.Base64
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECPrivateKeySpec

internal fun reconnectProof(key: Map<String, String>, token: String): String? {
  val scalar = key["d"] ?: return null
  val curve = KeyPairGenerator.getInstance("EC").run {
    initialize(ECGenParameterSpec("secp256r1"))
    (generateKeyPair().public as ECPublicKey).params
  }
  val spec = ECPrivateKeySpec(BigInteger(1, Base64.decode(scalar, Base64.URL_SAFE)), curve)
  val signature = Signature.getInstance("SHA256withECDSA").run {
    initSign(KeyFactory.getInstance("EC").generatePrivate(spec))
    update("t3-voice-reconnect:$token".toByteArray())
    sign()
  }
  val encoded = Base64.encodeToString(
    signature,
    Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING
  )
  return "${key["x"]}.${key["y"]}.$encoded"
}
