// Adobe InDesign ExtendScript (.jsx) — 静默打开 .indd 并导出标准印刷 PDF（含出血与裁切框）
// 由 Windows 辅助节点 worker.py 通过 InDesign Server / COM 调用
// 参数通过环境变量 SOPHORA_INDD_INPUT 与 SOPHORA_PDF_OUTPUT 传入

(function () {
    var inputPath = $.getenv("SOPHORA_INDD_INPUT");
    var outputPath = $.getenv("SOPHORA_PDF_OUTPUT");
    if (!inputPath || !outputPath) {
        throw new Error("Missing SOPHORA_INDD_INPUT or SOPHORA_PDF_OUTPUT");
    }

    app.scriptPreferences.userInteractionLevel = UserInteractionLevels.NEVER_INTERACT;

    var inFile = new File(inputPath);
    if (!inFile.exists) {
        throw new Error("Input InDesign file does not exist: " + inputPath);
    }

    var doc = app.open(inFile, false);
    try {
        var preset = app.pdfExportPresets.itemByName("[PDF/X-4:2008]");
        if (!preset.isValid) {
            preset = app.pdfExportPresets.itemByName("[High Quality Print]");
        }

        with (app.pdfExportPreferences) {
            useDocumentBleedWithPDF = true;
            cropMarks = false;
            bleedMarks = false;
            includeSlugWithPDF = false;
            exportReaderSpreads = false;
            subsetFontsBelow = 100;
        }

        var outFile = new File(outputPath);
        if (preset.isValid) {
            doc.exportFile(ExportFormat.PDF_TYPE, outFile, false, preset);
        } else {
            doc.exportFile(ExportFormat.PDF_TYPE, outFile, false);
        }
    } finally {
        doc.close(SaveOptions.NO);
    }
})();
