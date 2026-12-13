//go:build js && wasm

// The browser and the writer share this bridge to Go's complete HPKE suite.
package main

import (
	"crypto/hpke"
	"syscall/js"
)

var kem = hpke.MLKEM768X25519()

func bytesFromJS(v js.Value, limit int) []byte {
	if !v.InstanceOf(js.Global().Get("Uint8Array")) || v.Length() > limit {
		return nil
	}
	b := make([]byte, v.Length())
	js.CopyBytesToGo(b, v)
	return b
}

func bytesToJS(b []byte) js.Value {
	result := js.Global().Get("Uint8Array").New(len(b))
	js.CopyBytesToJS(result, b)
	clear(b)
	return result
}

func invoke(_ js.Value, args []js.Value) any {
	if len(args) != 4 {
		return nil
	}
	op := args[0].String()
	if op == "generate" {
		k, err := kem.GenerateKey()
		if err != nil {
			return nil
		}
		seed, err := k.Bytes()
		if err != nil {
			return nil
		}
		return js.ValueOf(map[string]any{"publicKey": bytesToJS(k.PublicKey().Bytes()), "seed": bytesToJS(seed)})
	}
	key := bytesFromJS(args[1], 1216)
	defer clear(key)
	info := bytesFromJS(args[2], 2048)
	limit := 8 << 20
	if op == "seal" {
		// The suite prepends a 1120-byte encapsulation and a 16-byte AEAD tag.
		limit -= 1136
	}
	data := bytesFromJS(args[3], limit)
	defer clear(data)
	if key == nil || info == nil || data == nil {
		return nil
	}
	switch op {
	case "public", "open":
		k, err := kem.NewPrivateKey(key)
		if err != nil {
			return nil
		}
		if op == "public" {
			return bytesToJS(k.PublicKey().Bytes())
		}
		out, err := hpke.Open(k, hpke.HKDFSHA256(), hpke.ChaCha20Poly1305(), info, data)
		if err == nil {
			return bytesToJS(out)
		}
	case "seal":
		k, err := kem.NewPublicKey(key)
		if err != nil {
			return nil
		}
		out, err := hpke.Seal(k, hpke.HKDFSHA256(), hpke.ChaCha20Poly1305(), info, data)
		if err == nil {
			return bytesToJS(out)
		}
	}
	return nil
}

func main() {
	js.Global().Set("semalityHPKE", js.FuncOf(invoke))
	select {}
}
