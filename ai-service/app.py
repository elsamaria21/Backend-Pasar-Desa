from flask import Flask, request, jsonify
from flask_cors import CORS
from PIL import Image, ImageOps, UnidentifiedImageError
from ultralytics import YOLO
from pathlib import Path
import numpy as np
import os
import threading
import time
import torch

# =====================================
# KONFIGURASI FLASK
# =====================================

BASE_DIR = Path(__file__).resolve().parent
MODEL_DIR = BASE_DIR / "models" / "trained"

app = Flask(__name__)
CORS(app)

app.config["MAX_CONTENT_LENGTH"] = 10 * 1024 * 1024

if torch.cuda.is_available():
    DEVICE = "cuda"
elif torch.backends.mps.is_available():
    DEVICE = "mps"
else:
    DEVICE = "cpu"

CONF_THRESHOLD = float(os.getenv("AI_CONF_THRESHOLD", "0.7"))

# Batas agar satu permintaan tidak menahan layanan terlalu lama (Node menunggu 30 dtk).
AI_QUEUE_TIMEOUT = float(os.getenv("AI_QUEUE_TIMEOUT_S", "8"))   # maks. antre menunggu giliran
AI_SCAN_BUDGET = float(os.getenv("AI_SCAN_BUDGET_S", "18"))      # maks. waktu menjalankan model
MAX_IMAGE_PIXELS = int(os.getenv("AI_MAX_PIXELS", str(40_000_000)))  # ~40 MP; foto ponsel 12-50 MP

# =====================================
# DAFTAR 9 MODEL YOLO LOKAL
# =====================================

MODEL_CONFIG = {
    "fruits_and_vegetables": "fruits_and_vegetables.pt",
    "jenis_beras": "jenis_beras.pt",
    "bawang_merah": "bawang_merah.pt",
    "bawang_putih": "bawang_putih.pt",
    "cabai_keriting": "cabai_keriting_merah.pt",
    "cabai": "cabai.pt",
    "chili": "chili.pt",
    "timun": "deteksi_timun.pt",
    "jagung": "jagung.pt",
}

# Cache model agar tidak dimuat berulang kali
loaded_models = {}
model_lock = threading.Lock()

# =====================================
# MEMUAT MODEL
# =====================================

def get_ai_model(model_name):

    if model_name not in MODEL_CONFIG:
        raise ValueError(f"Model '{model_name}' tidak tersedia")

    model_path = MODEL_DIR / MODEL_CONFIG[model_name]

    if not model_path.exists():
        raise FileNotFoundError(
            f"File model tidak ditemukan: {model_path}"
        )

    with model_lock:
        if model_name not in loaded_models:
            print(f"Memuat model: {model_name}")

            loaded_models[model_name] = YOLO(str(model_path))

            print(f"Model berhasil dimuat: {model_name}")

    return loaded_models[model_name]


# =====================================
# HOME
# =====================================

@app.route("/", methods=["GET"])
def home():
    return jsonify({
        "success": True,
        "message": "Pasar Desa AI Service berjalan!",
        "device": DEVICE
    })


# =====================================
# HEALTH CHECK
# =====================================

@app.route("/health", methods=["GET"])
def health():
    return jsonify({
        "success": True,
        "service": "Pasar Desa AI Service",
        "status": "running",
        "device": DEVICE,
        "available_models": list(MODEL_CONFIG.keys())
    })


# =====================================
# DAFTAR MODEL
# =====================================

@app.route("/models", methods=["GET"])
def models():

    model_list = []

    for name, filename in MODEL_CONFIG.items():
        path = MODEL_DIR / filename

        model_list.append({
            "name": name,
            "file": filename,
            "available": path.exists(),
            "loaded": name in loaded_models
        })

    return jsonify({
        "success": True,
        "total_models": len(model_list),
        "models": model_list
    })


# =====================================
# PREDIKSI GAMBAR
# =====================================

@app.route("/predict", methods=["POST"])
def predict():

    try:
        if "image" not in request.files:
            return jsonify({
                "success": False,
                "message": "Gambar tidak ditemukan. Gunakan field image."
            }), 400

        model_name = request.form.get(
            "model", "cabai_keriting"
        ).lower().strip()

        if model_name not in MODEL_CONFIG:
            return jsonify({
                "success": False,
                "message": "Nama model tidak tersedia",
                "available_models": list(MODEL_CONFIG.keys())
            }), 400

        file = request.files["image"]

        if not file.filename:
            return jsonify({
                "success": False,
                "message": "File gambar kosong"
            }), 400

        # Membaca gambar
        try:
            image = Image.open(file.stream).convert("RGB")
            image_array = np.array(image)

        except (UnidentifiedImageError, OSError):
            return jsonify({
                "success": False,
                "message": "Format gambar tidak valid"
            }), 400

        # Memuat model lokal
        model = get_ai_model(model_name)

        # Menjalankan prediksi (diserialkan: objek YOLO tidak aman dipakai paralel)
        with inference_lock:
            results = model.predict(
                source=image_array,
                conf=CONF_THRESHOLD,
                device=DEVICE,
                verbose=False
            )

        predictions = []

        for result in results:
            if result.boxes is None:
                continue

            for box in result.boxes:
                class_id = int(box.cls[0].item())
                confidence = float(box.conf[0].item())
                coordinates = box.xyxy[0].cpu().tolist()

                predictions.append({
                    "class_id": class_id,
                    "class_name": model.names[class_id],
                    "confidence": round(confidence, 4),
                    "confidence_percent": round(confidence * 100, 2),
                    "bbox": {
                        "x1": round(coordinates[0], 2),
                        "y1": round(coordinates[1], 2),
                        "x2": round(coordinates[2], 2),
                        "y2": round(coordinates[3], 2)
                    }
                })

        return jsonify({
            "success": True,
            "message": "Prediksi berhasil",
            "model": model_name,
            "device": DEVICE,
            "image_width": image.width,
            "image_height": image.height,
            "total_detections": len(predictions),
            "predictions": predictions
        })

    except ValueError as error:
        return jsonify({
            "success": False,
            "message": str(error)
        }), 400

    except Exception as error:
        print("ERROR PREDIKSI:", str(error))

        return jsonify({
            "success": False,
            "message": "Terjadi kesalahan saat melakukan prediksi"
        }), 500


# =====================================
# HELPER: BACA GAMBAR & JALANKAN MODEL
# =====================================

# Objek YOLO tidak aman dipakai paralel oleh banyak thread Flask,
# jadi seluruh inferensi diserialkan dengan satu lock.
# RLock: predict_auto memegang lock selama satu foto penuh (9 model), run_model masuk lagi.
inference_lock = threading.RLock()


def read_image_from_request():
    """Mengembalikan (image_pil, error_response). Salah satunya selalu None."""
    if "image" not in request.files:
        return None, (jsonify({
            "success": False,
            "message": "Gambar tidak ditemukan. Gunakan field image."
        }), 400)

    file = request.files["image"]

    if not file.filename:
        return None, (jsonify({
            "success": False,
            "message": "File gambar kosong"
        }), 400)

    try:
        image = Image.open(file.stream)  # malas: piksel belum didekode

        # Tolak foto berdimensi raksasa SEBELUM didekode (PNG kecil bisa berisi ratusan juta piksel).
        if image.width * image.height > MAX_IMAGE_PIXELS:
            return None, (jsonify({
                "success": False,
                "message": "Dimensi foto terlalu besar. Perkecil foto lalu coba lagi."
            }), 400)

        # Foto ponsel menyimpan rotasi di EXIF; tanpa ini piksel masuk ke model dalam keadaan miring.
        image = ImageOps.exif_transpose(image)
        return image.convert("RGB"), None
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError):
        return None, (jsonify({
            "success": False,
            "message": "Format gambar tidak valid"
        }), 400)


def run_model(model_name, image_array):
    model = get_ai_model(model_name)

    with inference_lock:
        results = model.predict(
            source=image_array,
            conf=CONF_THRESHOLD,
            device=DEVICE,
            verbose=False
        )

    predictions = []

    for result in results:
        if result.boxes is None:
            continue

        for box in result.boxes:
            class_id = int(box.cls[0].item())
            confidence = float(box.conf[0].item())
            coordinates = box.xyxy[0].cpu().tolist()

            predictions.append({
                "model": model_name,
                "class_id": class_id,
                "class_name": str(model.names[class_id]),
                "confidence": round(confidence, 4),
                "confidence_percent": round(confidence * 100, 2),
                "bbox": {
                    "x1": round(coordinates[0], 2),
                    "y1": round(coordinates[1], 2),
                    "x2": round(coordinates[2], 2),
                    "y2": round(coordinates[3], 2)
                }
            })

    return predictions


# =====================================
# PREDIKSI OTOMATIS (SEMUA MODEL TERSEDIA)
# Dipakai backend Node untuk fitur "Cari dengan Foto".
# =====================================

@app.route("/predict-auto", methods=["POST"])
def predict_auto():
    try:
        image, error = read_image_from_request()
        if error:
            return error

        image_array = np.array(image)

        predictions = []
        skipped = []

        # Satu foto = satu giliran penuh. Tanpa ini, 9 model dari beberapa foto saling menyela
        # sehingga SEMUA permintaan selesai terlambat (lalu time out bersamaan), bukan bergantian.
        if not inference_lock.acquire(timeout=AI_QUEUE_TIMEOUT):
            return jsonify({
                "success": False,
                "message": "Layanan AI sedang sibuk. Coba lagi sebentar."
            }), 503

        try:
            deadline = time.monotonic() + AI_SCAN_BUDGET

            for model_name in MODEL_CONFIG:
                if time.monotonic() > deadline:
                    skipped.append({"model": model_name, "reason": "waktu habis"})
                    continue

                try:
                    predictions.extend(run_model(model_name, image_array))
                except FileNotFoundError:
                    skipped.append({"model": model_name, "reason": "file model tidak ada"})
                except Exception as error:
                    print(f"ERROR MODEL {model_name}:", repr(error))
                    skipped.append({"model": model_name, "reason": "gagal dijalankan"})
        finally:
            inference_lock.release()

        if len(skipped) == len(MODEL_CONFIG):
            return jsonify({
                "success": False,
                "message": "Tidak ada model AI yang bisa dijalankan. Periksa folder models/trained."
            }), 503

        predictions.sort(key=lambda p: p["confidence"], reverse=True)

        return jsonify({
            "success": True,
            "message": "Prediksi berhasil",
            "device": DEVICE,
            "image_width": image.width,
            "image_height": image.height,
            "total_detections": len(predictions),
            "predictions": predictions,
            "skipped_models": skipped
        })

    except Exception as error:
        print("ERROR PREDIKSI AUTO:", repr(error))

        return jsonify({
            "success": False,
            "message": "Terjadi kesalahan saat melakukan prediksi"
        }), 500


# =====================================
# ERROR UKURAN FILE
# =====================================

@app.errorhandler(413)
def file_too_large(error):
    return jsonify({
        "success": False,
        "message": "Ukuran gambar maksimal 10 MB"
    }), 413


# =====================================
# RUN SERVER
# =====================================

def warm_up():
    """Muat semua model yang ada di awal agar scan pertama tidak lambat/time out."""
    for name in MODEL_CONFIG:
        try:
            get_ai_model(name)
        except FileNotFoundError as error:
            print("PERINGATAN:", error)
        except Exception as error:
            print(f"PERINGATAN: model {name} gagal dimuat:", repr(error))


if __name__ == "__main__":
    print("=" * 45)
    print("PASAR DESA AI SERVICE")
    print("DEVICE:", DEVICE)
    print("TOTAL MODEL:", len(MODEL_CONFIG))
    print("=" * 45)

    warm_up()

    # debug=True + host 0.0.0.0 membuka debugger Werkzeug (eksekusi kode jarak jauh).
    # Default: hanya localhost. Ubah AI_HOST=0.0.0.0 hanya bila backend ada di mesin lain.
    app.run(
        host=os.getenv("AI_HOST", "127.0.0.1"),
        port=int(os.getenv("AI_PORT", "5001")),
        debug=False,
        use_reloader=False
    )
