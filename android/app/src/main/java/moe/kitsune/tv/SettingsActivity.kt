package moe.kitsune.tv

import android.os.Bundle
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import androidx.activity.ComponentActivity

/** D-pad friendly screen to set the Kitsune server URL. */
class SettingsActivity : ComponentActivity() {

    private lateinit var input: EditText
    private lateinit var error: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_settings)

        input = findViewById(R.id.server_url)
        error = findViewById(R.id.error)
        val current = Prefs.serverUrl(this)
        input.setText(current.orEmpty())
        input.setSelection(input.text.length)

        input.setOnEditorActionListener { _, actionId, event ->
            val isEnter = event?.keyCode == KeyEvent.KEYCODE_ENTER && event.action == KeyEvent.ACTION_DOWN
            if (actionId == EditorInfo.IME_ACTION_DONE || isEnter) {
                save()
                true
            } else {
                false
            }
        }

        findViewById<Button>(R.id.btn_save).setOnClickListener { save() }
        findViewById<Button>(R.id.btn_cancel).apply {
            setOnClickListener { finish() }
            // On first run there is nothing to go back to.
            visibility = if (current == null) View.GONE else View.VISIBLE
        }

        input.requestFocus()
    }

    private fun save() {
        val url = Prefs.normalizeOrNull(input.text.toString())
        if (url == null) {
            error.setText(R.string.settings_invalid)
            error.visibility = View.VISIBLE
            input.requestFocus()
            return
        }
        Prefs.setServerUrl(this, url)
        setResult(RESULT_OK)
        finish()
    }
}
