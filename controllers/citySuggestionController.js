const cityService = require('../services/CitySuggestionService');
const pincodeService = require('../services/pincodeService');

exports.getCitySuggestions = async (req, res) => {
    try {
        const { q, state } = req.query;

        if (!q) {
            return res.status(400).json({
                success: false,
                message: 'Query parameter "q" is required (minimum 2 characters)'
            });
        }

        const suggestions = await cityService.getCitySuggestions(q, state);

        res.json({
            success: true,
            results: suggestions,
            count: suggestions.length
        });

    } catch (error) {
        console.error('[City Suggestions Error]:', error);
        res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

exports.getStateSuggestions = async (req, res) => {
    try {
        const { q } = req.query;
        const suggestions = cityService.getStateSuggestions(q || '');

        res.json({
            success: true,
            results: suggestions,
            count: suggestions.length
        });
    } catch (error) {
        console.error('[State Suggestions Error]:', error);
        res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};
// @desc  Resolve a 6-digit PIN code to its city/district and state
// @route GET /api/cities/pincode/:pincode
exports.getPincodeLocation = async (req, res) => {
    const { pincode } = req.params;

    if (!pincodeService.isValidPincode(pincode)) {
        return res.status(400).json({
            success: false,
            message: 'Enter a valid 6-digit pincode'
        });
    }

    try {
        const location = await pincodeService.lookupPincode(pincode);

        if (!location) {
            return res.status(404).json({
                success: false,
                message: 'No address found for this pincode'
            });
        }

        return res.json({ success: true, data: location });
    } catch (error) {
        // The lookup service is external, so treat an outage as "fill it in by
        // hand" rather than an error that blocks the form.
        console.error('[Pincode Lookup Error]:', error.message);
        return res.status(503).json({
            success: false,
            message: 'Could not look up this pincode right now. Please enter the city and state yourself.'
        });
    }
};
