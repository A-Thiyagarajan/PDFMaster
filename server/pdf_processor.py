import json
import os
import sys

def process_memory_kb():
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes

        class ProcessMemoryCounters(ctypes.Structure):
            _fields_ = [("cb", ctypes.c_ulong), ("PageFaultCount", ctypes.c_ulong), ("PeakWorkingSetSize", ctypes.c_size_t), ("WorkingSetSize", ctypes.c_size_t), ("QuotaPeakPagedPoolUsage", ctypes.c_size_t), ("QuotaPagedPoolUsage", ctypes.c_size_t), ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t), ("QuotaNonPagedPoolUsage", ctypes.c_size_t), ("PagefileUsage", ctypes.c_size_t), ("PeakPagefileUsage", ctypes.c_size_t)]

        counters = ProcessMemoryCounters()
        counters.cb = ctypes.sizeof(counters)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        psapi = ctypes.WinDLL("psapi", use_last_error=True)
        kernel32.GetCurrentProcess.restype = wintypes.HANDLE
        psapi.GetProcessMemoryInfo.argtypes = (wintypes.HANDLE, ctypes.POINTER(ProcessMemoryCounters), wintypes.DWORD)
        psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
        if psapi.GetProcessMemoryInfo(kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
            return int(counters.PeakWorkingSetSize // 1024)
        return 0
    try:
        import resource
        value = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return int(value if sys.platform != "darwin" else value // 1024)
    except Exception:
        return 0

try:
    import pymupdf as fitz
except Exception:
    import fitz


def fail(message):
    print(json.dumps({"error": message}))
    raise SystemExit(2)


def main():
    if len(sys.argv) < 5:
        fail("Invalid processor arguments.")
    tool, options_path, output_path, *input_paths = sys.argv[1:]
    try:
        with open(options_path, "r", encoding="utf-8") as handle:
            options = json.load(handle)
        if not input_paths:
            fail("Choose a PDF first.")
        doc = fitz.open(input_paths[0])
        if doc.is_pdf is False:
            fail("The uploaded file is not a valid PDF.")
        name = "updated.pdf"
        if tool == "compress":
            if doc.needs_pass and not doc.is_authenticated:
                fail("This PDF is password protected. Unlock it first using the authorized password.")
            levels = {
                "low": (88, 220),
                "recommended": (72, 150),
                "extreme": (52, 96),
            }
            quality, target_dpi = levels.get(str(options.get("level", "recommended")), levels["recommended"])
            # MuPDF rewrites eligible image XObjects and updates their PDF dictionaries
            # while preserving page content streams (including selectable text/vector art).
            doc.rewrite_images(dpi_threshold=target_dpi + 1, dpi_target=target_dpi, quality=quality,
                               lossy=True, lossless=True, bitonal=False, color=True, gray=True)
            doc.set_metadata({key: (value[:256] if isinstance(value, str) else value) for key, value in doc.metadata.items()})
            doc.save(output_path, garbage=4, deflate=True, clean=True, deflate_images=True, deflate_fonts=True)
            if os.path.getsize(output_path) >= os.path.getsize(input_paths[0]):
                os.unlink(output_path)
                fail("Compression did not reduce this file. The original is unchanged; try a stronger level or keep it.")
            name = "compressed.pdf"
        elif tool == "repair":
            # MuPDF rebuilds broken cross-reference tables while opening. Only save a
            # newly parsed document and validate it after reopening the output.
            try:
                repaired = fitz.open(input_paths[0], filetype="pdf")
                if not repaired.is_pdf or repaired.page_count < 1:
                    fail("No recoverable PDF pages were found. No repaired file was created.")
                repaired.save(output_path, garbage=4, deflate=True, clean=True)
                repaired.close()
                check = fitz.open(output_path)
                valid = check.is_pdf and check.page_count > 0
                check.close()
                if not valid:
                    os.unlink(output_path)
                    fail("Recovery output failed validation. No repaired file was created.")
                name = "repaired.pdf"
                print(json.dumps({"name": name, "max_rss_kb": process_memory_kb()}))
                return
            except SystemExit:
                raise
            except Exception as error:
                fail(f"PDF recovery failed; no output was created: {str(error)[:180]}")
        elif tool == "protect":
            password = str(options.get("password", ""))
            if len(password) < 4:
                fail("Choose a password with at least four characters.")
            owner = os.urandom(16).hex()
            doc.save(output_path, encryption=fitz.PDF_ENCRYPT_AES_256, user_pw=password, owner_pw=owner, permissions=fitz.PDF_PERM_ACCESSIBILITY | fitz.PDF_PERM_PRINT)
            name = "protected.pdf"
        elif tool == "unlock":
            password = str(options.get("password", ""))
            if doc.needs_pass and not doc.authenticate(password):
                fail("The supplied password is incorrect.")
            doc.save(output_path, encryption=fitz.PDF_ENCRYPT_NONE, garbage=4, deflate=True)
            name = "unlocked.pdf"
        elif tool == "redact":
            regions = [item.strip() for item in str(options.get("regions", "")).split(";") if item.strip()]
            if not regions:
                fail("Add at least one redaction region. No content was changed.")
            for item in regions:
                try:
                    page_no, x, y, width, height = [float(value.strip()) for value in item.split(",")]
                    index = int(page_no) - 1
                    if page_no != int(page_no) or index < 0 or index >= doc.page_count or width <= 0 or height <= 0:
                        raise ValueError()
                    page = doc[index]
                    rect = fitz.Rect(x, page.rect.height - y - height, x + width, page.rect.height - y)
                    if not page.rect.contains(rect):
                        raise ValueError()
                    page.add_redact_annot(rect, fill=(0, 0, 0), cross_out=False)
                except Exception:
                    fail(f"Invalid redaction region: {item}. Use page,x,y,width,height in PDF points.")
            for page in doc:
                page.apply_redactions(images=2, graphics=1, text=0)
            doc.save(output_path, garbage=4, deflate=True, clean=True)
            name = "redacted.pdf"
        elif tool == "sign":
            text = str(options.get("signature", "")).strip()
            if not text:
                fail("Enter the signer name or signature text.")
            pages = str(options.get("pages", "")).strip()
            targets = list(range(doc.page_count)) if not pages else [int(v.strip()) - 1 for v in pages.split(",") if v.strip().isdigit()]
            if not targets or any(i < 0 or i >= doc.page_count for i in targets):
                fail("Choose valid pages for the signature.")
            for index in targets:
                page = doc[index]
                x = float(options.get("x") or 48)
                y = float(options.get("y") or 72)
                page.insert_text((x, page.rect.height - y), text, fontsize=24, fontname="tiro", color=(.12, .16, .23), overlay=True)
                page.draw_line((x, page.rect.height - y + 5), (min(page.rect.width - 24, x + max(110, len(text) * 12)), page.rect.height - y + 5), color=(.12, .16, .23), width=.7, overlay=True)
            doc.save(output_path, garbage=4, deflate=True)
            name = "signed.pdf"
        elif tool == "forms":
            if options.get("mode") == "extract":
                values = {}
                for page in doc:
                    for widget in page.widgets() or []:
                        values[widget.field_name] = widget.field_value
                with open(output_path, "w", encoding="utf-8") as handle:
                    json.dump(values, handle, ensure_ascii=False, indent=2)
                print(json.dumps({"name": "form-fields.json", "type": "application/json", "max_rss_kb": process_memory_kb()}))
                return
            try:
                values = json.loads(options.get("values") or "{}")
            except Exception:
                fail("Form values must be valid JSON.")
            for page in doc:
                for widget in page.widgets() or []:
                    if widget.field_name in values:
                        widget.field_value = values[widget.field_name]
                        widget.update()
            doc.save(output_path, garbage=4, deflate=True)
            name = "filled-form.pdf"
        else:
            fail("This processor is not available.")
        print(json.dumps({"name": name, "pages": doc.page_count, "max_rss_kb": process_memory_kb()}))
    except SystemExit:
        raise
    except Exception as error:
        fail(f"PDF processing failed: {str(error)[:240]}")
    finally:
        try:
            doc.close()
        except Exception:
            pass


if __name__ == "__main__":
    main()
